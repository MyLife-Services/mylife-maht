/* imports */
import { pipeline, } from '@huggingface/transformers'
/* module constants */
const mConfig = {
	exampleWeight: 0.5,
	keywordWeight: 0.15,
	modelName: 'Xenova/all-MiniLM-L6-v2',
	pooling: 'mean',
	profileWeight: 0.35,
	thresholds: { choiceCount: 3, choiceScore: 0.2, handoffMargin: 0.05, handoffScore: 0.35, }, // @todo: calibrate with test harness
	topKExamples: 3,
}
/* module state: shared by every ObserverAgent instance, so the model and card embeddings load once per server process */
const mCardEmbeddings = new Map()
let mExtractor
/* classes */
/**
 * @class - ObserverAgent
 * @description Ranks which bots can best handle an out-of-scope request by embedding similarity against routing cards (`BotFactory.botCards()`). Stateless wrapper: model and embedding caches are module-level.
 */
class ObserverAgent {
	/**
	 * Ranks candidate bots for a request and recommends an action.
	 * @param {Object} param - `{ callerBotId, candidates, cards, request, }`; `candidates` are `{ botId, name, type, }`, `cards` come from `BotFactory.botCards()`
	 * @returns {Promise<Object>} - `{ action, choices, margin, ranked, success, }`; `action` is one of `handoff`, `choose`, `none`; `choices` are the candidates to act on
	 */
	async observe(param={}){
		const { callerBotId, candidates=[], cards=[], request, } = param
		if(!request?.length)
			return { action: 'none', choices: [], margin: 0, ranked: [], success: false, }
		const cardsByType = new Map(cards.map(card=>[card.type, card]))
		const eligible = candidates.filter(candidate=>candidate.botId!==callerBotId && cardsByType.has(candidate.type))
		if(!eligible.length)
			return { action: 'none', choices: [], margin: 0, ranked: [], success: true, }
		const [requestEmbedding] = await mEmbed([request])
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
			const examples = card.skills.flatMap(skill=>skill.examples ?? [])
			const [profile, ...exampleEmbeddings] = await mEmbed([mProfileText(card), ...examples])
			return { examples: exampleEmbeddings, profile, }
		})()
		embedding.catch(()=>mCardEmbeddings.delete(key)) // do not cache failure
		mCardEmbeddings.set(key, embedding)
	}
	return mCardEmbeddings.get(key)
}
function mDot(a, b){
	let sum = 0
	for(let i = 0; i<a.length; i++)
		sum += a[i] * b[i]
	return sum
}
/**
 * Embeds texts with the shared model; vectors are L2-normalized so dot product is cosine similarity.
 * @param {string[]} texts - Texts to embed
 * @returns {Promise<number[][]>} - One vector per text
 */
async function mEmbed(texts){
	mExtractor ??= pipeline('feature-extraction', mConfig.modelName)
		.catch(error=>{
			mExtractor = undefined // allow retry on next request
			throw error
		})
	const extractor = await mExtractor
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
/* exports */
export {
	ObserverAgent,
}
