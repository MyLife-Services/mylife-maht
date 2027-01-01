/* imports */
import { mkdirSync, } from 'node:fs'
import { env, pipeline, } from '@huggingface/transformers'
/* module constants */
const mConfig = {
	exampleWeight: 0.5,
	keywordWeight: 0.15,
	modelName: 'Xenova/all-MiniLM-L6-v2',
	pooling: 'mean',
	profileWeight: 0.35,
	thresholds: { choiceCount: 3, choiceScore: 0.2, handoffMargin: 0.05, handoffScore: 0.35, nameScore: 0.75, }, // @todo: calibrate with test harness
	topKExamples: 3,
}
const {
	SYSTEM_MODEL_CACHE_DIR: mModelCacheDir='/home/data/models',
} = process.env
if(mModelCacheDir?.length){ // persistent absolute path (e.g. Azure Linux `/home/data/models`) so deploys/restarts do not re-download the model
	try {
		mkdirSync(mModelCacheDir, { recursive: true, })
		env.cacheDir = mModelCacheDir
	} catch(error){
		console.log(`Observer::cannot use SYSTEM_MODEL_CACHE_DIR (${ mModelCacheDir }), using library default: ${ error.message }`)
	}
}
/* module state: shared by every ObserverAgent instance, so the model and card embeddings load once per server process */
const mCardEmbeddings = new Map()
const mNameEmbeddings = new Map() // keyed by lowercased bot name
let mExtractor
/* classes */
/**
 * @class - ObserverAgent
 * @description Ranks which bots can best handle an out-of-scope request by embedding similarity against routing cards (`BotFactory.botCards()`). Stateless wrapper: model and embedding caches are module-level.
 */
class ObserverAgent {
	/**
	 * Ranks candidate bots for a request and recommends an action.
	 * @param {Object} param - `{ callerBotId, candidates, cards, excludedBotIds, request, }`; `candidates` are `{ botId, name, type, }`, `cards` come from `BotFactory.botCards()`
	 * @returns {Promise<Object>} - `{ action, choices, margin, ranked, success, }`; `action` is one of `handoff`, `choose`, `none`; `choices` are the candidates to act on
	 */
	async observe(param={}){
		const { callerBotId, candidates=[], cards=[], excludedBotIds=[], request, } = param
		if(!request?.length)
			return { action: 'none', choices: [], margin: 0, ranked: [], success: false, }
		const cardsByType = new Map(cards.map(card=>[card.type, card]))
		const available = candidates.filter(candidate=>candidate.botId!==callerBotId && !excludedBotIds.includes(candidate.botId))
		const nameable = available.filter(candidate=>candidate.name?.length && candidate.type!=='proxy')
		const eligible = available.filter(candidate=>cardsByType.has(candidate.type))
		if(!eligible.length && !nameable.length)
			return { action: 'none', choices: [], margin: 0, ranked: [], success: true, }
		const [requestEmbedding] = await mEmbed([request])
		/* name-based routing: a bot addressed by name wins outright, with or without a skills card */
		const named = (await Promise.all(nameable.map(async candidate=>({
			...candidate,
			score: mIsAddressed(candidate.name, request)
				? 1 // embeddings lose a name inside a long sentence, so a direct address counts as a full match
				: Math.max(...(await mNameEmbedding(candidate.name)).map(vector=>mDot(requestEmbedding, vector))),
		}))))
			.sort((a, b)=>b.score-a.score)
		if(named[0]?.score>=mConfig.thresholds.nameScore){
			console.log(`Observer::named request "${ request }" => ${ named[0].name }/${ named[0].type }, score=${ named[0].score.toFixed(3) }`)
			return { action: 'handoff', choices: [named[0]], margin: named[0].score - (named[1]?.score ?? 0), ranked: named, success: true, }
		}
		const ranked = []
		for(const candidate of eligible){
			const card = cardsByType.get(candidate.type)
			const { examples, profile, } = await mCardEmbedding(card)
			const profileScore = mDot(requestEmbedding, profile)
			const exampleScore = mWeightedTopK(
				examples
					.map(example=>mDot(requestEmbedding, example))
					.sort((a, b)=>b-a)
					.slice(0, mConfig.topKExamples)
			)
			const keywordScore = mKeywordScore(card, request)
			ranked.push({
				botId: candidate.botId,
				exampleScore,
				keywordScore,
				name: candidate.name,
				profileScore,
				score: mConfig.profileWeight * profileScore
					+ mConfig.exampleWeight * exampleScore
					+ mConfig.keywordWeight * keywordScore,
				type: candidate.type,
			})
		}
		ranked.sort((a, b)=>b.score-a.score)
		console.log(`Observer::ranked for "${ request }":\n` + ranked.map(r=>`  ${ r.name }/${ r.type }: score=${ r.score.toFixed(3) } (profile=${ r.profileScore.toFixed(3) }, examples=${ r.exampleScore.toFixed(3) }, keyword=${ r.keywordScore.toFixed(3) })`).join('\n'))
		const margin = ranked.length>1
			? ranked[0].score - ranked[1].score
			: ranked[0].score
		const { choiceCount, choiceScore, handoffMargin, handoffScore, } = mConfig.thresholds
		const action = ranked[0].score>=handoffScore && margin>=handoffMargin
			? 'handoff'
			: ranked[0].score>=choiceScore
				? 'choose'
				: 'none'
		const choices = action==='handoff'
			? ranked.slice(0, 1)
			: action==='choose'
				? ranked.filter(({ score, })=>score>=choiceScore).slice(0, choiceCount)
				: []
		console.log(`Observer::action=${ action }, margin=${ margin.toFixed(3) }, thresholds=${ JSON.stringify(mConfig.thresholds) }`)
		return { action, choices, margin, ranked, success: true, }
	}
}
/* module functions */
/**
 * Returns (and caches) the embeddings for a routing card: one profile vector and one vector per skill example.
 * @param {Object} card - Routing card from `BotFactory.botCards()`
 * @returns {Promise<Object>} - `{ examples: number[][], profile: number[], }`
 */
function mCardEmbedding(card){
	const key = `${ card.id }@${ card.version ?? 0 }`
	if(!mCardEmbeddings.has(key)){
		const embedding = (async ()=>{
			const embedStart = Date.now()
			const examples = card.skills.flatMap(skill=>skill.examples ?? [])
			const [profile, ...exampleEmbeddings] = await mEmbed([mProfileText(card), ...examples])
			console.log(`Observer::card embedded ${ key }: 1 profile + ${ examples.length } examples in ${ Date.now() - embedStart }ms`)
			return { examples: exampleEmbeddings, profile, }
		})()
		embedding.catch(()=>mCardEmbeddings.delete(key)) // do not cache failure
		mCardEmbeddings.set(key, embedding)
	}
	return mCardEmbeddings.get(key)
}
/**
 * Whether the request addresses a bot by its exact name: an opening "(Hey) Name," or a verb such as "ask Name" / "talk to Name". A mere mention does not count.
 * @param {string} name - The member's name for the bot
 * @param {string} request - The member request
 * @returns {boolean}
 */
function mIsAddressed(name, request){
	const escaped = name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	const opening = `^\\s*(?:(?:hey|hi|hello|ok|okay)[\\s,]+)?${ escaped }\\s*[,:!]`
	const verb = `\\b(?:talk to|talk with|speak to|speak with|chat with|switch to|ask|tell|want|have)\\s+${ escaped }(?![\\p{L}\\p{N}])`
	return new RegExp(`${ opening }|${ verb }`, 'iu').test(request)
}
/**
 * Returns cached embeddings of the phrases that address a bot by name; shared by every member whose bot has the same name.
 * @param {string} name - The member's name for the bot
 * @returns {Promise<number[][]>} - One vector per phrase
 */
function mNameEmbedding(name){
	const key = name.trim().toLowerCase()
	if(!mNameEmbeddings.has(key)){
		const embedding = mEmbed([`Talk to ${ key }`, `I want to speak with ${ key }`, `Ask ${ key }`])
		embedding.catch(()=>mNameEmbeddings.delete(key)) // do not cache failure
		mNameEmbeddings.set(key, embedding)
	}
	return mNameEmbeddings.get(key)
}
function mDot(a, b){
	let sum = 0
	for(let i = 0; i<a.length; i++)
		sum += a[i] * b[i]
	return sum
}
/**
 * Loads (once per process) the shared embedding model, retrying transient network failures (e.g. ECONNRESET) with backoff; a final failure is not cached, so the next request tries again.
 * @returns {Promise<Function>} - The feature-extraction pipeline
 */
function mExtractorLoad(){
	if(!mExtractor){
		console.log(`Observer::loading embedding model ${ mConfig.modelName }, cache: ${ env.cacheDir }`)
		const loadStart = Date.now()
		mExtractor = (async ()=>{
			const attempts = 3
			for(let attempt = 1; ; attempt++){
				try {
					const extractor = await pipeline('feature-extraction', mConfig.modelName)
					console.log(`Observer::embedding model ready in ${ Date.now() - loadStart }ms`)
					return extractor
				} catch(error){
					console.log(`Observer::model load attempt ${ attempt }/${ attempts } failed: ${ error?.cause?.code ?? error?.message }`)
					if(attempt>=attempts)
						throw error
					await new Promise(resolve=>setTimeout(resolve, 1000 * 2 ** attempt))
				}
			}
		})()
		mExtractor.catch(()=>{ mExtractor = undefined })
	}
	return mExtractor
}
/**
 * Embeds texts with the shared model; vectors are L2-normalized so dot product is cosine similarity.
 * @param {string[]} texts - Texts to embed
 * @returns {Promise<number[][]>} - One vector per text
 */
async function mEmbed(texts){
	const extractor = await mExtractorLoad()
	const output = await extractor(texts, { normalize: true, pooling: mConfig.pooling, })
	return output.tolist()
}
/**
 * Keyword adjustment: skill tags are positive signals, the template's `outOfScope` phrases are negative signals.
 * @param {Object} card - Routing card
 * @param {string} request - The member request
 * @returns {number} - Score adjustment, positive or negative
 */
function mKeywordScore(card, request){
	const { outOfScope=[], skills=[], } = card
	const text = request.toLowerCase()
	let score = 0
	for(const tag of skills.flatMap(skill=>skill.tags ?? []))
		if(text.includes(tag.toLowerCase()))
			score += 0.08
	for(const phrase of outOfScope)
		if(text.includes(phrase.toLowerCase()))
			score -= 0.06
	return score
}
function mProfileText(card){
	const { description, name, skills, } = card
	return [
		`Agent name: ${ name }.`,
		description ? `Agent description: ${ description }.` : '',
		`Skills: ${ skills.map(skill=>skill.name).filter(Boolean).join('; ') }.`,
		`Skill descriptions: ${ skills.map(skill=>skill.description).filter(Boolean).join('; ') }.`,
		`Tags: ${ skills.flatMap(skill=>skill.tags ?? []).join(', ') }.`,
	]
		.filter(Boolean)
		.join(' ')
}
function mWeightedTopK(scores){
	const weights = scores.length>=3
		? [0.6, 0.3, 0.1]
		: scores.length===2
			? [0.7, 0.3]
			: [1]
	return scores.reduce((total, score, index)=>total + score * weights[index], 0)
}
/**
 * Preloads the embedding model and the routing-card embeddings in the background, so the first member request does not pay for it. Never throws; failures are logged and retried on first use.
 * @param {Object[]} cards - Routing cards (`BotFactory.botCards()`)
 * @returns {Promise<void>}
 */
async function warmObserver(cards=[]){
	const warmStart = Date.now()
	console.log(`Observer::warm-up started for ${ cards.length } routing card(s): ${ cards.map(({ id, version, })=>`${ id }@${ version }`).join(', ') || 'none' }`)
	try {
		await mExtractorLoad()
		await Promise.all(cards.map(card=>mCardEmbedding(card)))
		console.log(`Observer::warm-up complete in ${ Date.now() - warmStart }ms; first request will not wait`)
	} catch(error){
		console.log(`Observer::warm-up failed (will retry on first use): ${ error?.cause?.code ?? error?.message }`)
	}
}
/* exports */
export {
	ObserverAgent,
	warmObserver,
}
