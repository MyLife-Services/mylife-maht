/* imports */
import { Conversation, Message, } from '../../models.mjs'
import { standardizeA2ACard, } from '../../controllers/a2a-functions.mjs'
import { ObserverAgent } from './observer.mjs'
/* module constants */
const {
	OPENAI_MAHT_GPT_OVERRIDE: mBotIdOverride,
	SYSTEM_COMPACTION_THRESHOLD,
	SYSTEM_EXCHANGE_FIDELITY,
} = process.env
const mCompactionThreshold=parseInt(SYSTEM_COMPACTION_THRESHOLD) || 100,
	mDefaultBotTypeArray = [ 'avatar', 'personal-avatar', 'system-avatar'],
	mDefaultBotType = mDefaultBotTypeArray[0],
	mDefaultGreeting = 'avatar', // greeting routine
	mDefaultGreetings = ['Welcome to MyLife! I am here to help you!'],
	mDefaultIcon = 'default.png',
	mDefaultTeam = 'memory',
	mExchangeFidelity = parseInt(SYSTEM_EXCHANGE_FIDELITY) || 10,
	mProxyChatTypes = ['chat', 'conversation', 'converse',],
	mRequiredBotTypes = ['personal-avatar']
/* classes */
/**
 * @class - Bot
 * @private
 * @todo - are private vars for factory and llm necessary, or passable?
 */
class Bot {
	#agentInstructions // [] of { id, instructions: [{ skillId, instruction, }] } **note**: id=agentId; one entry per agent
	#chatBlock=false
	#passedTo // `{ botId, name, type, }` of the bot this bot's current request was passed to via `callAvatar`, recorded once the response finishes
	#consulted // `{ declined, }` while this bot is answering a `callAvatar` consult from another bot; otherwise `undefined`
	#collectionsAgent
	#conversation
	#documentName
	#factory
	#feedback
	#firstAccess=false
	#greetingRoutine
	#greetings
	#icon
	#id
	#instructionNodes
	#llm
	#llmProvider
	#mcpTools=[]
	#preChatContext = [] // will include any messages needed to get pre-added to /chat conversation (like greeting)
	#promptVariables = {} // { [key]: { key, value, } }
	#retirable
	#toolOptions={}
	#toolsOverride=[]
	#type
	constructor(botData, llm, factory){
		const { agentInstructions=[], feedback=[], greeting=mDefaultGreeting, greetings=mDefaultGreetings, icon, id, llmProvider, llmProviders: { defaultProvider='openai', providers=[], }={}, name, unaccessed, retirable, toolOptions={}, tools, toolsOverride=[], type=mDefaultBotType, version, ..._botData } = botData
		if(!id)
			throw new Error('Bot cannot be created, no id present')
		this.#factory = factory
		this.#llm = llm
		const { buttons, options, ...__botData } = _botData // remove additional unwriteable nodes from botData)
		this.#agentInstructions = agentInstructions
		this.#documentName = name
		this.#feedback = feedback
		this.#firstAccess = unaccessed
		this.#greetings = greetings
		this.#id = id
		this.#type = type
		this.#greetingRoutine = this.#type.replace('personal-', '')
		this.#instructionNodes = this.#factory.botInstructionNodes(type)
		this.#llmProvider = {
			...(
				providers.find(provider=>provider.provider===(defaultProvider ?? llmProvider))
					?? this.#factory.botLLMProvider(this.#type)
					?? {}
			)
		}
		this.#retirable = retirable
			?? this.#factory.botRetirable(this.#type)
			?? true
		Object.assign(this, this.globals.sanitize(__botData))
		this.#icon = icon
			?? this.#factory.botIcon(this.#type)
			?? this.card?.icon
			?? mDefaultIcon
		if(toolOptions)
			this.#toolOptions = toolOptions
		if(Array.isArray(toolsOverride))
			this.#toolsOverride.push(...toolsOverride.filter(tool=>typeof tool==='string'))
		if(Array.isArray(tools))
			this.#migrateLegacyTools(tools)
		// @stub - this.#collectionsAgent = new CollectionsAgent(llm, factory)
	}
	/* public functions */
	/**
	 * Saves state for the last active item for a specific bot
	 * @param {Guid} itemId - The Item Id
	 * @returns {Promise<boolean>} - `true` if the update succeeded
	 */
	async activateItem(itemId){
		const response = await this.update({ activeItemId: itemId, })
		return this.activeItemId===itemId
	}
	/**
	 * Adds a tool to the bot's tool list if available from Globals.botTools and not already present.
	 * @param {string} toolName - Name of function/tool to 
	 * @returns {boolean} - Whether the tool was added/available
	 */
	addTool(toolName){
		if(this.hasTool(toolName))
			return true
		const tool = this.globals.botTool(toolName)
		if(!!tool && !this.#toolsOverride.includes(toolName))
			this.#toolsOverride.push(toolName)
		this.#toolOptions.blocked ??= []
		const index = this.#toolOptions.blocked.indexOf(toolName)
		if(index!==-1)
			this.#toolOptions.blocked.splice(index, 1)
		this.#saveTools()
		return !!tool
	}
	/**
	 * Chat with the active bot.
	 * @todo - deprecate avatar in favor of either botAgent or `this`
	 * @param {string} message - The member request
	 * @param {string} originalMessage - The original message
	 * @param {boolean} allowSave - Whether to save the conversation, defaults to `true`
	 * @param {Avatar} avatar - The Member Avatar instance
	 * @returns {Promise<Conversation>} - The Conversation instance updated with the chat exchange
	 */
	async chat(message, originalMessage, allowSave=true, avatar, { consulted=false, }={}){
		if(this.isMyLife && !this.isAvatar)
			throw new Error('Only Q, MyLife Corporate Intelligence, is available for non-member conversation.')
		this.chatBlock(true)
		let Conversation
		if(consulted)
			this.#consulted = { declined: false, }
		try {
			Conversation = await this.getConversation()
			let interceptSuccess = false
			Conversation.prompt = message
			Conversation.originalPrompt = originalMessage
			Conversation.exchangeStart(this.globals.newGuid)
			if(this.type!=='proxy')
				Conversation.interceptSuccess = await mCallLLM(Conversation, allowSave, this.#llm, this.#factory, avatar)
			else
				await mCallProxy(Conversation, allowSave, this.#factory, this.card)
			if(this.#passedTo) // after the LLM turn, so the cancelled `callAvatar` response is already deleted
				await mRecordPassedRequest(Conversation, this.#passedTo, originalMessage ?? message, allowSave, this.#llm, this.#factory)
					.catch(error=>console.log(`Bot::chat could not record passed request: ${ error.message }`)) // never lose the member's answer over the note
			if(!this.accessed)
				this.accessed = true
		} catch(error) {
			console.error('Error during chat:', error)
		} finally {
			if(Conversation && this.#consulted)
				Conversation.consultDeclined = this.#consulted.declined // read by `BotAgent.routeRequest`
			this.#consulted = undefined
			this.#passedTo = undefined
			this.chatBlock(false)
		}
		return Conversation
	}
	/**
	 * Whether this bot is currently answering a `callAvatar` consult from another bot. Consulted bots must not route onward.
	 * @returns {boolean}
	 */
	get consulted(){
		return !!this.#consulted
	}
	/**
	 * Called by the `callAvatar` handler when a consulted bot itself deems the request out-of-scope; the consult resolves as declined.
	 * @returns {void}
	 */
	consultDecline(){
		if(this.#consulted)
			this.#consulted.declined = true
	}
	/**
	 * Called by the `callAvatar` handler when another bot has answered this bot's request; `chat()` then records a short note in this bot's conversation.
	 * @param {Object} match - `{ botId, name, type, }` of the bot the request was passed to
	 * @returns {void}
	 */
	passRequest(match){
		this.#passedTo = match
	}
	/**
	 * Blocks chat functions during critical operations to prevent memory update conflicts. Should be used in conjunction with `try...finally` to ensure proper unblocking.
	 * @param {boolean} state - Whether to block or unblock chat functions
	 * @throws {Error} Throws an error if an attempt is made to update memory while a chat block is active
	 * @returns {void}
	 */
	chatBlock(state){
		if(state && this.#chatBlock)
			throw new Error('Memory update in progress — please try again in a moment.', { code: 'LLM_IN_PROGRESS', status: 503, })
		this.#chatBlock = state
	}
    /**
     * Get collection items for this bot.
	 * @stub - add political team
     * @returns {Promise<Array>} - The collection items (no wrapper)
     */
	async collections(type=this.type){
		switch(type){
			case 'avatar':
			case 'personal-avatar':
				type='chat'
				break
			case 'diary':
			case 'journal':
			case 'journaler':
				type='entry'
				break
			case 'biographer':
			case 'personal-biographer':
				type='memory'
				break
			default: // defaults to AssistantType
				break
		}
		const collections = await this.#factory.collections(type)
		return collections
	}
	/**
	 * Creates a text string for a developer message that outlines the collection items available to this intelligence.
	 * @returns {string|undefined} - Developer message string
	 */
	async collectionItemListing(){
		if(this.isMyLife || this.isAvatar) // Not an accessible route for system or avatar entities at this point
			return
		const collection = await this.collections()
		if(!collection?.length)
			return
		const collectionList = collection
			.map(item=>(`id: ${ item.id }, title: "${ item.title }"`))
			.join('\n')
		const developerMessage = `I have access to the following items for ${ this.type } collections (for internal intelligence use):\n${ collectionList }`
		return developerMessage
	}
    /**
     * Submits message content and id feedback to bot.
     * @param {string} message_id - LLM message id
     * @param {boolean} isPositive - Positive or negative feedback, defaults to `true`
     * @param {string} message - Message content (optional)
     * @returns {Object} - The feedback object
     */
	async feedback(message_id, isPositive=true, message=''){
		this.#feedback.push(isPositive)
		const botData = { feedback: this.#feedback, }
		this.update(botData) // no `await`
		const response = {
			message,
			message_id,
			success: true,
		}
		return response
	}
	/**
	 * Retrieves `this` Bot instance.
	 * @returns {Bot} - The Bot instance
	 */
	getBot(){
		return this
	}
	/**
	 * Retrieves the Conversation instance for this bot, creating a new one if not extant.
	 * @param {Object[]} messages - Seed items for a new conversation: { type: 'message', role, content, } (optional)
	 * @returns {Promise<Conversation>} - The Conversation instance
	 */
	async getConversation(messages=[]){
		if(typeof messages === 'string' && messages.length)
			messages = [messages]
		if(this.#preChatContext.length){
			messages.unshift(...this.#preChatContext
				.map(({message, role='assistant', })=>({ type: 'message', role, content: message, })))
			this.#preChatContext = []
		}
		if(!this.#conversation){
			const { id, llmProvider, type, } = this
			let { thread_id, } = this
			this.#conversation = await mConversationStart('chat', type, this, thread_id, llmProvider, this.#llm, this.#factory, messages)
			if(type!=='proxy' && thread_id!==this.conversation.thread_id)
				this.setThread(this.conversation.thread_id) // saves new id to bot file
		}
		return this.#conversation
	}
	/**
	 * Grants or revokes access to a bot for this proxy Agent.
	 * @param {Guid} botId - The Bot id
	 * @param {boolean} grant - Whether to grant or revoke access
	 * @returns {Promise<boolean>} - Whether the operation was successful
	 */
	async grantAccess(botId, grant=true){
		if(!this.isProxy || !this.access?.length)
			return false
		if(grant){
			if(!this.access.includes(botId))
				this.access.push(botId)
		} else
			this.access = this.access.filter(id=>id!==botId)
		this.update({ access: this.access, })
		return true
	}
	/**
	 * Retrieves a greeting message from the active bot.
	 * @param {boolean} dynamic - Whether to use dynamic greetings (`true`) or static (`false`)
	 * @param {string} greetingPrompt - The prompt for the dynamic greeting
	 * @param {Avatar} Avatar - The Avatar instance
	 * @returns {Object} - The Response object { responses, routine, success, }
	 */
	async greeting(dynamic=false, greetingPrompt='Greet me and tell me briefly what we did last and prompt me to continue', Avatar){
		if(dynamic && this.type==='proxy')
			return {
				error: 'Cannot access dynamic greeting routine',
				responses: ['I currently have no connection with my foundational intelligence, so my greeting is generic'],
				success: false,
			}
		let firstAccess=this.#firstAccess,
			responses=[],
			routine=this.#greetingRoutine
		if(!firstAccess){
			let greetings
			if(dynamic){
				this.chatBlock(true)
				try {
					greetings = await mBotGreetings(this.thread_id, this.llmProvider, greetingPrompt, this.#llm, this.#factory, Avatar)
				} finally {
					this.chatBlock(false)
				}
			} else
				greetings = this.#llm?.extractResponses([this.greetings[Math.floor(Math.random() * this.greetings.length)]], undefined, 'greeting')
					?? [{ message: this.greetings[0], role: 'assistant', type: 'greeting', }]
			responses.push(...greetings)
			if(!this.isMyLife) // system bots are shared by all visitors and never chat via `getConversation`, the only reader of this context
				this.#preChatContext.push(...responses)
		}
		return {
			firstAccess,
			responses,
			routine,
			success: true,
		}
	}
	/**
	 * Checks if the bot has a specific tool by name in { function: name, }; **note**: ignores capitalization.
	 * @param {string} toolName - The name of the tool to check for
	 * @returns {boolean} - Whether the bot has the specified tool
	 */
	hasTool(toolName){
		const name = toolName?.toLowerCase()
		return this.tools?.some(tool=>(tool?.name ?? tool?.type)?.toLowerCase()===name)
	}
	/**
	 * Get the template version of a template node system label when updating underlying value.
	 * @param {string} node - Node name to retrieve label
	 * @returns {string} - The System label; note that variable content goes after the string
	 */
	instructionNodeLabel(node){
		return this.#factory.botInstructionNodeLabel(node, this.#type)
	}
    /**
     * Migrates Conversation from an old thread to a newly-created destination thread, observable in `this.Conversation`.
     * @returns {Promise<boolean>} - Whether the migration was successful
     */
	async migrateChat(){
		let success = false
		this.chatBlock(true)
		try {
			success = await mMigrateChat(this, this.#llm)
		} finally {
			this.chatBlock(false)
		}
		return success
	}
	/**
	 * Grants or revokes proxy instructions to a bot. These instructions are stored in a separate field array to be incorporated in general bot instructions at the end of the instructions. 
	 * @param {Guid} proxyId - The Proxy id
	 * @param {boolean} grant - Whether to grant or revoke access
	 * @param {string} purpose - The purpose of the instructions to grant
	 * @param {string} skillId - The skill id associated with the instructions, defaults to `chat`
	 * @returns {Promise<Object>} - The result of the operation
	 */
	async proxyInstructions(proxyId, grant=true, purpose, skillId='chat'){
		if(this.isProxy)
			return { error: 'Proxy Agents cannot have instructions to other proxy agents.', success: false, }
		if(grant){
			if(!purpose?.length)
				return { error: 'Purpose required to grant proxy instructions.', success: false, }
			const instructionPayload = {
				skillId,
				instruction: `AGENT ID: ${ proxyId }\nSKILL: ${ skillId }\nPURPOSE: ${ purpose.trim() }`
			}
			let agent = this.#agentInstructions.find(agent=>agent.id===proxyId)
			if(!agent){
				agent = { id: proxyId, instructions: [instructionPayload], }
				this.#agentInstructions.push(agent)
			} else {
				const existingInstruction = agent.instructions.find(inst=>inst.skillId==skillId) // allow loose match
				if(existingInstruction)
					existingInstruction.instruction = instructionPayload.instruction // overwrite existing
				else
					agent.instructions.push(instructionPayload) // create
			}
		} else
			this.#agentInstructions = this.#agentInstructions.filter(agent=>agent.id!==proxyId)
		!this.#agentInstructions.length && !this.isAvatar
			? this.removeTool('callExternalAgent')
			: this.addTool('callExternalAgent')
		this.update({ agentInstructions: this.#agentInstructions, })
		return {
			instructions: this.#agentInstructions,
			success: true,
			tools: this.tools,
		}
	}
	/**
	 * Removes a tool from the bot's tool list. Irrelevant if doesn't exist, no error thrown or return.
	 * @param {string} toolName - The name of the tool to remove
	 * @returns {void}
	 */
	removeTool(toolName){
		this.#toolOptions.blocked ??= []
		if(!this.#toolOptions.blocked.includes(toolName))
			this.#toolOptions.blocked.push(toolName)
		const index = this.#toolsOverride?.indexOf(toolName) ?? -1
		if(index!==-1)
			this.#toolsOverride.splice(index, 1)
		this.#saveTools()
	}
	/**
	 * Updates a Bot instance's data.
	 * @param {Object} botData - The bot data to update
	 * @returns {Promise<Bot>} - The updated Bot instance
	 */
	async update(botData){
		this.globals.sanitize(botData)
		const { agentInstructions, feedback, id, mbr_id, type, ...updatedNodes } = await mBotUpdate(botData, this, this.#factory, this.#llm)
		Object.assign(this, updatedNodes)
		return this
	}
	/**
	 * Sets the thread id (external conversation id) for the internal bot data.
	 * @param {string} thread_id - The thread id (now `conversation` in OpenAI)
	 * @returns {Promise<void>}
	 */
	async setThread(thread_id){
		if(!thread_id?.length)
			throw new Error('`thread_id` required to `setThread()`')
		const { id, } = this
		this.thread_id = thread_id
		const bot = {
			id,
			thread_id,
		}
		await this.#factory.updateBot(bot)
	}
	/**
	 * Takes an array of messages and summarizes the content.
	 * @param {string} transcript - Message transcript to summarize
	 * @returns {Promise<string>} - Intelligent summarization of content
	 */
	async summarizeMessages(transcript){
		return await this.#factory.compactMessages(transcript)
	}
	/* getters/setters */
	get accessed(){
		return !this.#firstAccess
	}
	set accessed(accessed=true){
		if(accessed){
			this.update({
				unaccessed: false,
			})
			this.#firstAccess = false
		}
	}
	get agentCard(){
		return this.isProxy ? standardizeA2ACard(this.card) : null
	}
	get agentEndpoint(){
		return this.agentCard?.url
	}
	get agentInstructions(){
		return this.#agentInstructions
	}
	/**
	 * Gets the frontend bot object.
	 * @getter
	 */
	get bot() {
		return {
			...this.botVariables,
			...this.botCore,
		}
	}
	/**
	 * Gets the core bot object, which includes all essential properties of the bot: { access, activeItemId, buttons, description, disclaimer, flags, icon, id, itemForms, name, options, overrideRoutineGreeting, prompts, purpose, retirable, skills, type, url, version, }
	 * @getter
	 */
	get botCore(){
		const { access, activeItemId, buttons, card, description, disclaimer, flags, icon, id, itemForms, name, options, overrideRoutineGreeting, prompts, purpose, retirable, skills, type, url, } = this
		return {
			access,
			activeItemId,
			buttons,
			description,
			disclaimer,
			flags,
			icon,
			id,
			itemForms,
			name,
			options,
			overrideRoutineGreeting,
			prompts,
			purpose,
			retirable,
			skills,
			type,
			url,
			version: this.isProxy
				? card?.version ?? '1.0'
				: this.botVersion
		}
	}
	/**
	 * Gets the bot's variables from the factory based on bot type, or an empty object if no variables are found. This is _not_ written to local memory space, as it is global, generic and not currently overwritten.
	 * @getter
	 */
	get botVariables(){
		const { options, } = this
		const optionVariables = {}
		options?.forEach(option=>{
			if(option.variable && typeof option.variable === 'string')
				optionVariables[option.variable] = this[option.variable]
		})
		return optionVariables
	}
	/**
	 * Gets the bot's version from the factory based on bot type, or an empty string if no version is found. This is _not_ written to local memory space, as it is global, generic and not currently overwritten.
	 * @getter
	 */
	get botVersion(){
		return String(this.#factory.botVersion(this.type))
	}
	/**
	 * Gets the bot's buttons from the factory based on bot type, or an empty array if no buttons are found. This is _not_ written to local memory space, as it is global, generic and not currently overwritten.
	 * @getter
	 * @returns {array} - An array of button objects for the bot
	 */
	get buttons(){
		return this.#factory.botButtons(this.type)
			?? []
	}
	get conversation(){
		return this.#conversation
	}
	get conversation_id(){
		return this.thread_id
			?? this.conversation?.thread_id
			?? this.conversation?.id
	}
	get globals(){
		return this.#factory.globals
	}
	get greetings(){
		return this.#greetings
	}
	set greetings(greetings){
		if(
				Array.isArray(greetings)
			&&	greetings.length
			&&	greetings.every(item => typeof item === 'string')
		)
			this.#greetings = greetings
	}
	get icon(){
		return this.#icon
	}
	get id(){
		return this.#id
	}
	get instructionsCurrent(){
		if(this.isMyLife && typeof this.instructions==='string' && this.instructions.trim().length)
			return this.instructions // system bots carry their own instructions; template is fallback
		return this.#factory.botInstructions(this.type, this)
	}
	get instructionNodes(){
		return this.#instructionNodes
	}
	set instructionNodes(instructionNode){
		this.#instructionNodes.add(instructionNode)
	}
	get instructionNodeValues(){
		return [...this.#instructionNodes].reduce((acc, key)=>{
			if(this[key])
				acc[key] = this[key]
			return acc
		}, {})
	}
	get isAvatar(){
		return mDefaultBotTypeArray.includes(this.type)
	}
	get isBiographer(){
		return ['personal-biographer', 'biographer'].includes(this.type)
	}
	get isMyLife(){
		return this.#factory.isMyLife
	}
	get isProxy(){
		return this.type==='proxy'
	}
	get itemForms(){
		return this.#factory.botItemForms(this.type)
	}
	get llmProvider(){ // @returns {Object} - { *model, *provider, *type, version, }
		return this.#llmProvider
	}
	get mcpTools(){
		if(!this.isAvatar && !this.#mcpTools.length && this.tools?.length)
			this.tools.forEach(tool=>{ // create mcp from openai function tools
				if(tool.type!=='function')
					return
				const { description, parameters, } = tool.function
				let { name, } = tool.function
				const inputSchema = {
					type: 'object',
					properties: {},
					required: [],
				}
				if(parameters?.properties)
					inputSchema.properties = parameters.properties
				if(parameters?.required?.length)
					inputSchema.required.push(...parameters.required)
				name = name.replace(/[A-Z]/g, match=>`_${ match.toLowerCase() }`)
				const _tool = {
					name,
					description,
					inputSchema,
				}
				this.#mcpTools.push(_tool)
			})
		return this.#mcpTools
	}
	get name(){
		return this.bot_name
	}
	set name(name){
		this.bot_name = name
	}
	/**
	 * Gets the bot's frontend options from the factory based on bot type, or an empty array if no options are found. This is _not_ written to local memory space, as it is global, generic and not currently overwritten.
	 * @getter
	 * @returns {array} - An array of option objects for the bot
	 */
	get options(){
		return this.#factory.botOptions(this.type)
	}
	get promptVariables(){
		return this.#promptVariables
	}
	/**
	 * Updates prompt variables with incoming `obj` payload
	 * @setter
	 * @param {object|array|string} variables - The prompt variables to set, either as an object of key-value pairs, an array of variable names or objects with name and value, or a single variable name as a string (in which case the value will be pulled from the bot instance)
	 */
	set promptVariables(variables){
		if(!variables)
			return
		switch(true){
			case typeof variables === 'string':
				this.#promptVariables[variables] = this[variables] ?? ''
				break
			case Array.isArray(variables):
				for(const variable of variables)
					this.promptVariables = variable
				break
			case typeof variables === 'object':
				if((variables.name || variables.key) && variables.value !== undefined)
					this.#promptVariables[variables.name ?? variables.key] = variables.value ?? ''
				else
					for(const [key, value] of Object.entries(variables))
						this.#promptVariables[key] = value ?? ''
				break
		}
	}
	get retirable(){
		return this.#retirable
	}
	get toolOptions(){
		return this.#toolOptions
	}
	get tools(){
		return this.#factory.botTools(this.type, this.#toolsOverride, this.#toolOptions)
	}
	get type(){
		return this.#type
	}
	/* private functions */
	/**
	 * One-time migration: moves legacy stored `tools` that are not in the template into `toolsOverride` (names only), then persists so it never re-runs.
	 * @param {Array} tools - Legacy stored tools (objects or strings)
	 * @returns {void}
	 */
	async #migrateLegacyTools(tools){
		const templateTools = new Set(this.#factory.botTemplate(this.#type)?.tools ?? [])
		tools
			.map(tool=>typeof tool==='string'
				? tool
				: tool?.function?.name ?? tool?.name ?? tool?.type
			)
			.filter(name=>
				   name?.length
				&& !templateTools.has(name)
				&& !!this.globals.botTool(name) // known MyLife function tools only
				&& !this.#toolsOverride.includes(name)
			)
			.forEach(name=>this.#toolsOverride.push(name))
		await this.#saveTools(true) // writes toolsOverride (even if empty) → marker set
	}
	/**
	 * Writes bot-specific tool updates to the server
	 * @private
	 * @param {boolean} removeLegacyTools - whether or not to set botData.tools = `undefined`
	 * @returns {Promise<void>}
	 */
	async #saveTools(removeLegacyTools=false){
		const botData = {
			id: this.id,
			toolOptions: this.#toolOptions,
			toolsOverride: this.#toolsOverride,
		}
		if(removeLegacyTools)
			botData.tools = undefined // Dataservices.patch(): `undefined` → Cosmos `remove`; path must exist
		try {
			await this.#factory.updateBot(botData)
		} catch(error) {
			console.error('Bot::#saveTools()::error', this.id, error)
		}
	}
}
/**
 * @class - BotAgent
 * @public
 * @description - BotAgent is an interface to assist in creating, managing and maintaining a Member Avatar's bots.
 */
class BotAgent {
	#activeBot
    #activeTeam
    #avatar
    #bots
    #factory
	#fileConversation
	#llm
	#pendingConversations = new Map() // `${ sessionId }|${ botId }` -> Promise<Conversation>, while a first conversation is being created
	#sessionConversations = new Map() // sessionId -> Map(botId -> Conversation); system avatar only, bots are shared and conversations are not
	#teams
	#vectorstoreId
	//
	#observer
    constructor(factory, llm){
        this.#factory = factory
        this.#llm = llm
		this.#observer = new ObserverAgent()
    }
	/**
	 * Initializes the BotAgent instance.
	 * @async
	 * @param {Guid} Avatar - The Avatar instance
	 * @param {string} vectorstoreId - The Vectorstore id
	 * @returns {Promise<BotAgent>} - The BotAgent instance
	 */
    async init(Avatar){
        if(!Avatar)
            throw new Error('Avatar required')
        this.#avatar = Avatar
		this.#bots = []
		this.#vectorstoreId = Avatar.vectorstoreId
		const teamData = await this.#factory.teams(true, 'member')
		this.#teams = teamData.map(teamData=>new Team(teamData, this.#factory))
		await mInit(this, this.#bots, this.#avatar, this.#factory, this.#llm)
		return this
    }
	/* public functions */
	addProxy(botData, teamId){
		if(this.#bots.some(bot=>bot.id===botData.id))
			return
		const proxyBot = new Bot(botData, undefined, this.#factory)
		this.#bots.push(proxyBot)
		const { id, } = proxyBot
		this.proxyAccess(id, this.avatarId, true)
		this.setActiveBot(id)
	}
	/**
	 * Retrieves Bot instance by id or type, defaults to personal-avatar.
	 * @param {Guid} botId - The Bot id
	 * @param {string} botType - The Bot type
	 * @param {boolean} strict - Whether to match bot type or allow for avatar response, defaults to `false`
	 * @returns {Promise<Bot>} - The Bot instance
	 */
	bot(botId, botType, strict=false){
		const Bot = (
			botType?.length
				? this.#bots.find(bot=>[botType, `personal-${ botType }`, botType.replace('personal-', '') ].includes(bot.type))
				: this.#bots.find(bot=>bot.id===botId)
			)
				?? (strict ? null : this.avatar)
		return Bot
	}
	/**
	 * Creates a bot instance.
	 * @param {Object} botData - The bot data object
	 * @param {boolean} active - Whether to set the created bot as active, defaults to `true`
	 * @returns {Bot} - The created Bot instance
	 */
	async botCreate(botData, active=true){
		const Bot = await mBotCreate(this.avatarId, this.#vectorstoreId, botData, this.#llm, this.#factory)
		this.#bots.push(Bot)
		if(active)
			this.setActiveBot(Bot.id)
		return Bot
	}
	/**
	 * Deletes a bot instance.
	 * @async
	 * @param {Guid} botId - The Bot id
	 * @returns {Promise<boolean>} - Whether or not operation was successful
	 */
	async botDelete(botId){
		if(this.#factory.isMyLife)
			return false
		const success = await mBotDelete(botId, this, this.#llm, this.#factory)
		return success
	}
	/**
	 * Chat with the active bot, mutating Conversation instance with the exchange.
	 * @param {Conversation} Conversation - The Conversation instance
	 * @param {boolean} allowSave - Whether to save the conversation, defaults to `true`
	 * @param {Q/Avatar} Avatar - The Avatar instance
	 * @returns {Promise<Conversation>} - The Conversation instance
	 */
	async chat(Conversation, allowSave=true, Avatar){
		if(!Conversation)
			throw new Error('Conversation instance required')
		Conversation.processStartTime
		Conversation.exchangeStart(this.globals.newGuid)
		await mCallLLM(Conversation, allowSave, this.#llm, this.#factory, Avatar)
		return Conversation
	}
	/**
	 * Gets a session's conversation with a bot, creating it on first request. For the system avatar, whose bots are shared by all visitors: this registry is the only place visitor conversations live. Simultaneous first requests share one conversation.
	 * @async
	 * @param {string} sessionId - The session id
	 * @param {Bot} Bot - The bot to converse with, from `.bots`
	 * @returns {Promise<Conversation>} - The session's Conversation with that bot
	 */
	async conversation(sessionId, Bot){
		if(!sessionId?.length)
			throw new Error('Session id required')
		if(!Bot?.id?.length)
			throw new Error('Bot required')
		const { id: botId, } = Bot
		const existing = this.#sessionConversations.get(sessionId)?.get(botId)
		if(existing)
			return existing
		const key = `${ sessionId }|${ botId }`
		let pending = this.#pendingConversations.get(key)
		if(!pending){
			pending = this.conversationStart('chat', 'system-avatar', Bot)
				.then(Conversation=>{
					if(!this.#sessionConversations.has(sessionId))
						this.#sessionConversations.set(sessionId, new Map())
					this.#sessionConversations.get(sessionId).set(botId, Conversation)
					return Conversation
				})
				.finally(()=>this.#pendingConversations.delete(key))
			this.#pendingConversations.set(key, pending)
		}
		return pending
	}
	/**
	 * Initializes a conversation, currently only requested by System Avatar, but theoretically could be requested by any externally-facing Member Avatar as well. **note**: not in Q because it does not have a #botAgent yet.
	 * @param {string} type - The type of conversation, defaults to `chat`
	 * @param {string} form - The form of conversation, defaults to `system-avatar`
	 * @param {Bot} bot - Bot to start the conversation with (optional)
	 * @param {string} prompt - The prompt for the conversation (optional)
	 * @param {string} mbr_id - The member id to use for conversation (optional)
	 * @returns {Promise<Conversation>} - The Conversation instance
	 */
	async conversationStart(type='chat', form='system-avatar', bot, prompt, mbr_id){
		const Bot = bot
			?? this.activeBot
			?? this.avatar
		let { llmProvider, } = Bot
		if(type==='experience')
			llmProvider = this.#factory.actor.llmProvider
    	const Conversation = await mConversationStart(type, form, Bot, undefined, llmProvider, this.#llm, this.#factory, prompt, undefined, mbr_id)
		return Conversation
	}
	/**
	 * Deletes a chat conversation.
	 * @param {Conversation} Conversation - The Conversation instance
	 * @param {boolean} localDelete - Whether to delete locally, defaults to `true`
	 * @returns {Conversation} - The deleted Conversation instance
	 */
	async deleteChat(Conversation, localDelete=true){
		if(!Conversation)
			throw new Error('Conversation instance required')
		await mDeleteChat(Conversation, localDelete, this.#llm, this.#factory)
		this.#forgetConversation(Conversation)
		return Conversation
	}
	/**
	 * Ends a session's conversations: deletes each from the LLM and the registry. Stored transcripts are kept. One failure does not stop the rest.
	 * @async
	 * @param {string} sessionId - The session id
	 * @returns {Promise<number>} - The number of conversations ended
	 */
	async endSession(sessionId){
		if(!sessionId?.length)
			return 0
		const prefix = `${ sessionId }|`
		await Promise.allSettled([...this.#pendingConversations] // a conversation still being created must not outlive the session
			.filter(([key])=>key.startsWith(prefix))
			.map(([, pending])=>pending))
		const conversations = this.#sessionConversations.get(sessionId)
		this.#sessionConversations.delete(sessionId)
		let ended = 0
		for(const Conversation of conversations?.values() ?? [])
			try {
				await mDeleteChat(Conversation, false, this.#llm, this.#factory)
				ended++
			} catch(error){
				console.error(`BotAgent::endSession::conversation ${ Conversation.id } not deleted from LLM:`, error.message)
			}
		return ended
	}
    /**
     * Given an itemId, evaluates aspects of item summary. Evaluate content is a vanilla function for MyLife, so does not require intervening intelligence and relies on the factory's modular LLM.
     * @param {Guid} itemId - The item id
     * @returns {Object} - The Response object { instruction, responses, success, }
     */
	async evaluate(itemId){
		this.#avatar.backupResponses = {
			agent: Avatar.activeBot.type,
			message: `I was unable to evaluate the item: ${ !id ? 'item not found' : 'summary missing' }`,
			type: 'system',
		}
        const response = await this.#factory.evaluate(itemId) ?? backupResponses
		return response
	}
	async genericBot(botType='avatar'){
		return this.avatar
	}
	/**
	 * Gets the correct bot for the item type and form.
	 * @todo - deprecate
	 * @param {string} itemForm - The item form
	 * @param {string} itemType - The item type
	 * @returns {string} - The assistant type
	 */
	getAssistantType(itemForm='biographer', itemType='memory'){
		switch(itemType.toLowerCase()){
			case 'action':
				switch(itemForm.toLowerCase()){
					case 'political':
					default:
						return 'activism'
				}
			case 'memory':
				return 'biographer'
			case 'entry':
				switch(itemForm.toLowerCase()){
					case 'diary':
						return 'diary'
					case 'journal':
					case 'journaler':
						return 'journaler'
				}
			case 'issue':
				return 'political-stance'
			case 'value':
				return 'political-values'
			default:
				return 'avatar'
		}
	}
    /**
     * Get a static or dynamic greeting from a bot, defaults to the active bot.
     * @param {boolean} dynamic - Whether to use LLM for greeting
     * @param {string} greetingPrompt - The prompt for the dynamic greeting
     * @param {Bot} Bot - The bot to greet with, defaults to the active bot
	 * @returns {Object} - The Response object { responses, routine, success, }
     */
    async greeting(dynamic=false, greetingPrompt='Greet me with what we did last', Bot=this.activeBot){
        const greeting = await Bot.greeting(dynamic, greetingPrompt, this.#avatar)
        return greeting
    }
	/**
	 * Begins or continues a living memory conversation.
	 * @param {Object} item - Memory item from database
	 * @param {string} memberInput - The member input (with instructions)
	 * @returns {Object} - The living memory object
	 */
	async liveMemory(item, memberInput='NEXT'){
		const { biographer, } = this
		const { livingMemory, } = this.#avatar
		if(!livingMemory.id?.length){
			const { id: botId, llmProvider, type, } = biographer
			memberInput = `## LIVE Memory Trigger\n### VARiABLES\nitemId: ${ item.id }\nsummary: "${ item.summary }"\n`
			const Conversation = await mConversationStart('memory', type, biographer, undefined, llmProvider, this.#llm, this.#factory, memberInput)
			Conversation.action = 'living'
			Conversation.itemId = item.id
			livingMemory.Conversation = Conversation
			livingMemory.id = this.#factory.newGuid
			livingMemory.item = item
			livingMemory.turns = 0
		}
		const { Conversation, } = livingMemory
		Conversation.prompt = memberInput
		livingMemory.turns++
		Conversation.exchangeStart()
		console.log('BotAgent.liveMemory()', Conversation.prompt)
		await mCallLLM(Conversation, false, this.#llm, this.#factory, this.#avatar)
		return livingMemory
	}
    /**
     * Migrates a bot to a new, presumed combined (with internal or external) bot.
     * @param {Guid} botId - The bot id
     * @returns {Promise<Bot>} - The migrated Bot instance
     */
    async migrateBot(botId){
		throw new Error('migrateBot() not yet implemented')
    }
    /**
     * Migrates a chat conversation from an old thread to a newly created (or identified) destination thread.
     * @param {Guid} botId - Bot id whose Conversation is to be migrated
     * @returns {boolean} - Whether or not operation was successful
     */
    async migrateChat(botId){
		/* validate request */
		if(this.#factory.isMyLife)
			throw new Error('Chats with Q cannot be migrated.')
		const Bot = this.bot(botId)
		if(!Bot)
			return false
        /* execute request */
		return await Bot.migrateChat() // no Conversation save
    }

	/**
	 * Routes an out-of-scope request: the Observer ranks the member's other bots, the top-ranked bot is consulted (a real chat in its own conversation with its own tools; the active bot is NOT changed). A consulted bot that declines (itself calls `callAvatar`) or yields nothing is excluded and the request re-ranked, up to `maxConsults` times.
	 * @param {Object} param - `{ allowSave, avatar, callerBotId, request, }`
	 * @returns {Promise<Object>} - `{ answer, choices, match, success, }`; `answer`/`match` are `undefined` when no bot could help
	 */
	async routeRequest({ allowSave=true, avatar, callerBotId, request, }={}){
		const maxConsults = 2 // hard cap: guarantees termination
		const excludedBotIds = []
		let success = false
		for(let attempt = 1; attempt<=maxConsults; attempt++){
			const { action, choices=[], success: observed, } = await this.observe({ callerBotId, excludedBotIds, request, })
			success = !!observed
			console.log(`BotAgent::routeRequest observer outcome (attempt ${ attempt }): ${ action }, success: ${ observed }, excluded: ${ excludedBotIds.length }, choices: ${ choices.map(({ name, type, score, })=>`${ name }/${ type }/${ score?.toFixed(3) }`).join(', ') || 'none' }`)
			if(action==='none' || !choices.length)
				break
			const [match] = choices // highest-ranked answers; the rest are offered as buttons
			const Bot = this.bot(match.botId)
			if(!Bot){
				excludedBotIds.push(match.botId)
				continue
			}
			console.log(`BotAgent::routeRequest consulting ${ match.name } (${ match.type }, ${ match.botId }); active bot remains ${ this.activeBot?.type }`)
			const Conversation = await Bot.chat(request, request, allowSave, avatar, { consulted: true, })
			const texts = (Conversation?.getMessages(true) ?? [])
				.map(({ content, message, })=>message ?? content)
				.filter(text=>typeof text==='string' && text.length)
			if(Conversation?.consultDeclined || !texts.length){
				console.log(`BotAgent::routeRequest ${ match.name } declined or produced nothing; excluding and re-ranking`)
				excludedBotIds.push(match.botId)
				continue
			}
			return { answer: texts.join('\n\n'), choices, match, success: true, }
		}
		return { answer: undefined, choices: [], match: undefined, success, }
	}
	/**
	 * Ranks the member's other bots for an out-of-scope request via the shared Observer.
	 * @param {Object} param - `{ callerBotId, excludedBotIds, request, }`
	 * @returns {Promise<Object>} - Observer outcome `{ action, margin, ranked, success, }`
	 */
	async observe({ callerBotId, excludedBotIds=[], request, }={}){
		const candidates = this.#bots.map(({ id: botId, name, type, })=>({ botId, name, type, }))
		const cards = this.#factory.botCards()
		console.log(`BotAgent::observe candidates: ${ candidates.map(({ name, type, })=>`${ name }/${ type }`).join(', ') }; routing cards: ${ cards.map(({ id, version, })=>`${ id }@${ version }`).join(', ') || 'NONE (templates lack \`skills\`; check bot-instructions in database)' }`)
		return await this.#observer.observe({ callerBotId, candidates, cards, excludedBotIds, request, })
	}
    /**
     * Cascade search for variable through: bot => botAgent => Avatar => factory => factory.core; returns string even if complex object found.
     * @param {string} variable - Prompt variable name
	 * @param {Bot} Bot - The Bot instance to search first, defaults to active bot
     * @returns {string} - The prompt variable value
     */
    promptVariable(variable, Bot=this.activeBot){
		let variableValue = Bot?.[variable]
			?? this[variable]
			?? this.#avatar[variable] // synthetic digital self
			?? this.avatar[variable] // personal-avatar bot
			?? this.#factory[variable] // botAgent factory
			?? this.#factory.core[variable] // MyLife human core entry
			?? 'unknown'
		if(typeof variableValue!=='string')
			if(Array.isArray(variableValue))
				 variableValue = variableValue.join(', ')
			else
				variableValue = JSON.stringify(variableValue)
        return variableValue
    }
    /**
     * Grants or revokes access to a proxy Agent for a specific MyLife bot.
     * @param {Guid} proxyId - The proxy Agent id
     * @param {Guid} botId - The Bot id
     * @param {boolean} grant - Whether to grant or revoke access
	 * @param {string} skillId - The skill id associated with the instructions, defaults to first skill id
     * @returns {Promise<Object>} - Return from assigning instructions to bot
     */
	async proxyAccess(proxyId, botId, grant=true, skillId){
		if(botId===this.avatarId && !grant)
			return { error: 'Cannot revoke access to proxy agent for Avatar', success: false, }
		const Proxy = this.#findBot(proxyId)
        if(!Proxy)
            return { error: 'Proxy Agent cannot be found, cannot grant access.', success: false, }
		if(!Proxy.isProxy)
			return { error: 'Proxy Agent is not a valid proxy.', success: false, }
		if(!Proxy.purpose?.length && grant)
			return { error: 'Proxy Agent purpose as defined by the member is required to grant access.', success: false, }
		skillId = skillId
			?? Proxy.skills?.[0]?.id
			?? 'chat'
        const Bot = this.#findBot(botId)
        if(!Bot)
            return { error: 'Assigned Bot does not exist, cannot grant access.', success: false, }
        if(!await Proxy.grantAccess(botId, grant))
			return { error: `Failed to ${ grant ? 'grant' : 'revoke' } access to proxy agent.`, success: false, }
		const result = await Bot.proxyInstructions(proxyId, grant, Proxy.purpose, skillId)
		if(!result.success)
			await Proxy.grantAccess(botId, !grant) // revert
		return result
	}
	/**
	 * Sets the active bot for the BotAgent.
	 * @async
	 * @param {Guid} botId - The Bot id
	 * @param {boolean} dynamic - Whether to use dynamic greetings, defaults to `false`
     * @returns {Object} - Activated Response object: { activeItemId, firstAccess, id, instructions, responses, routine, success, version, }
	 */
	async setActiveBot(botId=this.avatar?.id, dynamic=false){
		let version
		const Bot = this.#findBot(botId)
		const success = !!Bot
		if(!success)
			return { id: botId, success, }
		this.#activeBot = Bot
		dynamic = dynamic && !this.#factory.isMyLife
		if(this.#factory.isMyLife)
			botId = null
		else {
			const { botVersion, id, } = Bot
			botId = id
			version = botVersion
		}
		const { firstAccess, responses, routine, success: greetingSuccess, } = await Bot.greeting(dynamic, `Greet member while thanking them for selecting you`, this.#avatar)
		return {
			id: botId,
			activeItemId: Bot.activeItemId ?? null,
			firstAccess,
			responses,
			routine,
			success,
			version,
		}
	}
	/**
	 * Sets the active team for the BotAgent if `teamId` valid; subsequently sets active bot.
	 * @param {Guid} teamId - The Team id
	 * @returns {Promise<Object>} - The response object, includes Active Team object: { botResponse, error, responses, success, team, }
	 */
	async setActiveTeam(teamId, activateAvatar=false){
		if(this.isMyLife)
			return
		if(!this.globals.isValidGuid(teamId))
			throw new Error('Valid teamId required to set active team.')
		const response = {
			team: this.#activeTeam,
		}
		if(teamId!==this.#activeTeam?.id){
			const team = this.team(teamId)
			if(!team){
				response.error = new Error('Team not found with requested id: ' + teamId)
				response.success = false
				return response
			}
			const { defaultActiveType, defaultTypes, } = team
			let activeBot
			for(const type of defaultTypes)
				if(!this.bot(null, type, true))
					await this.botCreate({ type, }, false)
			activeBot = activateAvatar
				? this.avatar
				: this.bot(null, defaultActiveType)
					?? this.avatar
			this.#activeTeam = team
			response.team = this.#activeTeam
			const botResponse = await this.setActiveBot(activeBot.id)
			response.botResponse = botResponse
		}
		return response
	}
	/**
	 * Summarizes a file document.
	 * @param {string} fileId - The file id
	 * @param {string} fileName - The file name
	 * @param {Number} processStartTime - The process start time, defaults to `Date.now()`
	 * @param {Avatar} Avatar - The Avatar instance
	 * @returns {Promise<Messages[]>} - The array of messages to respond with
	 */
	async summarize(fileId, fileName, processStartTime=Date.now(), Avatar){
		if(!fileId?.length && !fileName?.length)
			return responses
		let prompts = []
		if(fileId?.length)
			prompts.push(`id=${ fileId }`)
		if(fileName?.length)
			prompts.push(`file-name=${ fileName }`)
		const prompt = `Summarize file document: ${ prompts.join(', ') }`
		if(!this.#fileConversation)
			this.#fileConversation = await this.conversationStart('file-summary', 'member-avatar', undefined, prompt)
		this.#fileConversation.prompt = prompt
		await mCallLLM(this.#fileConversation, false, this.#llm, this.#factory, Avatar)
		const responses = this.#fileConversation.getMessages(true)
        return responses
	}
	/**
	 * Retrieves a team by id, defaults to active team id.
	 * @param {Guid|string|null} teamId - The team id to retrieve, defaults to active team id
	 * @returns {Object} - The team object
	 */
	team(teamId){
		teamId = teamId
			?? this.#activeTeam?.id
			?? mDefaultTeam
		const team = this.teams.find(team=>team.id===teamId || team.name.toLowerCase()===teamId.toLowerCase())
		return team
	}
	/**
	 * Updates a bot instance.
	 * @param {Object} botData - The bot data to update
	 * @param {Object} botOptions - Options for updating the bot
	 * @returns {Promise<Bot>} - The updated Bot instance
	 */
	async updateBot(botData, botOptions){
		const { bot_name, id, name, purpose, } = botData
		if(!this.globals.isValidGuid(id))
			throw new Error('`id` parameter required')
		if(typeof name==='string' && name.trim().length){ // name cannot be modified, convert to bot_name, if bot_name not already set
			if(typeof bot_name!=='string' || !bot_name.trim().length)
				botData.bot_name = name.trim()
			delete botData.name
		}
		const Bot = this.#bots.find(bot=>bot.id===id)
		if(!Bot)
			throw new Error(`Bot not found with id: ${ id }`)
		const { access, isProxy, } = await Bot.update(botData, botOptions)
		if(isProxy && access?.length && purpose?.length) // update instructions if proxy and there are bots assigned access
			access.forEach(botId=>this.proxyAccess(id, botId, true)) // no await needed
		return Bot
	}
    /* getters/setters */
	/**
	 * Gets the active Bot instance.
	 * @getter
	 * @returns {Bot} - The active Bot instance
	 */
	get activeBot(){
		return this.#activeBot
	}
	/**
	 * Gets the active team.
	 * @getter
	 * @returns {Object} - The active team object
	 */
	get activeTeam(){
		return this.#activeTeam
	}
	/**
	 * Gets the active bot id for the BotAgent.
	 * @getter
	 * @returns {Guid} - The active bot id
	 */
	get activeBotId(){
		return this.#activeBot?.id
	}
	/**
	 * Gets the primary avatar for Member.
	 * @getter
	 * @returns {Bot} - The primary avatar Bot instance
	 */
	get avatar(){
		const Bot = this.#bots.find(Bot=>Bot.isAvatar===true)
		return Bot
	}
	/**
	 * Gets the Avatar id for whom this BotAgent is conscripted.
	 * @getter
	 * @returns {string} - The Avatar id
	 */
	get avatarId(){
		return this.#avatar?.id
	}
	/**
	 * Gets the Biographer bot for the BotAgent.
	 * @getter
	 * @returns {Bot} - The Biographer Bot instancebot()
	 */
	get biographer(){
		const Biographer = this.#bots.find(bot=>bot.isBiographer)
		return Biographer
	}
	/**
	 * Gets the array of bots employed by this BotAgent.
	 * @getter
	 * @returns {Bot[]} - The array of bots
	 */
	get bots(){
		return this.#bots
	}
	/**
	 * Gets every registered session conversation (system avatar).
	 * @getter
	 * @returns {Conversation[]} - The session Conversation instances
	 */
	get conversations(){
		return [...this.#sessionConversations.values()].flatMap(conversations=>[...conversations.values()])
	}
	/**
	 * Returns system globals object.
	 * @getter
	 * @returns {Object} - System globals object
	 */
	get globals(){
		return this.#factory.globals
	}
	get greetings(){
		return this.#activeBot.greetings
	}
	/**
	 * Returns whether BotAgent is employed by MyLife (`true`) or Member (`false`).
	 * @getter
	 * @returns {boolean} - Whether BotAgent is employed by MyLife, defaults to `false`
	 */
	get isMyLife(){
		return this.#factory.isMyLife
	}
	/**
	 * Retrieves list of available MyLife Teams.
	 * @getter
	 * @returns {Object[]} - The array of MyLife Teams
	 */
	get teams(){
        return this.#teams
	}
	/**
	 * Returns the Vectorstore id for the BotAgent.
	 * @getter
	 * @returns {string} - The Vectorstore id
	 */
	get vectorstoreId(){
		return this.#vectorstoreId
	}
	/* private functions */
	/**
	 * Finds a bot by id. Unlike `bot()`, this only finds by id, and can return `null`.
	 * @param {Guid} botId - The Bot id
	 * @returns {Bot|null} - The Bot instance or null if not found
	 */
	#findBot(botId){
		return this.#bots.find(bot=>bot.id===botId)
	}
	#forgetConversation(Conversation){
		for(const [sessionId, conversations] of this.#sessionConversations){
			for(const [botId, registered] of conversations)
				if(registered===Conversation)
					conversations.delete(botId)
			if(!conversations.size)
				this.#sessionConversations.delete(sessionId)
		}
	}
}
/**
 * @class - Team
 * @private
 */
class Team {
	#factory
	constructor(teamData, factory){
		this.#factory = factory
		Object.assign(this, this.#factory.globals.sanitize(teamData))
	}
	get team(){
		return {
			allowCustom: this.allowCustom,
			allowProxy: this.allowProxy,
			allowedBotTypes: this.allowedBotTypes,
			allowedItemTypes: this.allowedItemTypes,
			collection: this.collection,
			defaultActiveType: this.defaultActiveType,
			defaultTypes: this.defaultTypes,
			description: this.description,
			id: this.id,
			name: this.name,
			primaryCollectionTypes: this.primaryCollectionTypes,
			title: this.title,
		}
	}
}
/* modular functions */
/**
 * Creates bot and returns associated `bot` object.
 * @module
 * @async
 * @param {Guid} avatarId - The Avatar id
 * @param {string} vectorstore_id - The Vectorstore id
 * @param {Object} botData - The bot proto-data
 * @param {LLMServices} llm - The LLMServices instance (for injection to Bot)
 * @param {AgentFactory} factory - Agent Factory instance
 * @returns {Promise<Bot>} - Created Bot instance
*/
async function mBotCreate(avatarId, vectorstore_id, botData, llm, factory){
	/* validation */
	const { type, } = botData
	if(!avatarId?.length || !type?.length)
		throw new Error('avatar id and type required to create bot')
	const template = factory.botTemplate(type)
	if(!template)
		throw new Error('bot instructions not found for type: ' + type)
	const { defaults: { name: defaultBotName, }={}, } = template
	const greetings = factory.botGreetings(type, botData)
	const id = factory.newGuid
	const name = `bot_${ type }_${ factory.mbr_id }_${ id }`
	const typeShort = type.split('-').pop()
    let {
		bot_name,
        description,
		purpose,
    } = botData
	bot_name ??= defaultBotName ?? `My ${ typeShort }`
	description ??= purpose ?? `I am a ${ typeShort } for ${ factory.memberName }`
	const validBotData = {
		being: 'bot', // intentionally hard-coded
		bot_name,
		description,
		unaccessed: true,
		greetings,
		id,
		name,
		object_id: avatarId,
		provider: 'openai',
		purpose: description,
		type,
		unaccessed: true, // removed after first chat
		vectorstore_id,
	}
	botData = await factory.createBot(validBotData) // repurposed incoming botData
	const newBot = new Bot(botData, llm, factory)
	return newBot
}
/**
 * Deletes the bot requested from bot-agent memory, all long-term storage, and any proxy instructions.
 * @param {Guid} botId - The bot id to delete
 * @param {BotAgent} BotAgent - BotAgent instance
 * @param {LLMServices} llm - The LLMServices instance
 * @param {AgentFactory} factory - The Factory instance
 * @returns {Promise<boolean>} - Whether or not operation was successful
 */
async function mBotDelete(botId, BotAgent, llm, factory){
	const Bot = BotAgent.bot(botId)
	const { access, id, type, thread_id, } = Bot
    const cannotRetire = ['actor', 'system', 'personal-avatar']
    if(cannotRetire.includes(type))
        return false
	if(Bot.isProxy) /* delete proxy agent instructions */
		if(access?.length)
			access.forEach(async accessBot => await BotAgent.proxyAccess(id, accessBot, false))
	const index = BotAgent.bots.findIndex(bot =>bot.id === id)
	if(index !== -1) /* delete from memory */
		BotAgent.bots.splice(index, 1)
    await factory.deleteItem(id) /* delete bot from Cosmos */
	if(thread_id?.length) /* delete thread from LLM provider */
	    await llm.deleteConversation(thread_id)
	return true
}
/**
 * Returns set of dynamically generated Greeting messages.
 * @module
 * @param {string} thread_id - The thread id
 * @param {Object} llmProvider - The LLM provider object: { *id, *type, }
 * @param {string} greetingPrompt - The prompt for the greeting
 * @param {LLMServices} llm - OpenAI object
 * @param {AgentFactory} Factory - Agent Factory object
 * @param {Avatar} Avatar - The Avatar instance
 * @returns {Promise<Array>} - The array of string messages to respond with
 */
async function mBotGreetings(thread_id, llmProvider, greetingPrompt=`Greet me enthusiastically`, llm, Factory, Avatar){
	const responses = await llm.getLLMResponse(thread_id, llmProvider, greetingPrompt, Factory, Avatar)
		?? mDefaultGreetings
	const response = llm.extractResponses(responses, undefined, 'greeting')
    return response
}
/**
 * Updates bot in Cosmos, and if necessary, in LLM. Returns unsanitized bot data document.
 * @module
 * @param {Object} botData - Bot data update object
 * @param {Bot} Bot - The Bot instance
 * @param {AgentFactory} factory - Factory instance
 * @param {LLMServices} llm - OpenAI object
 * @returns {Promise<Object>} - Allowed (and written) bot data object (dynamic construction): { id, type, ...anyNonRequired }
 */
async function mBotUpdate(botData, Bot, factory, llm){
	if(Bot.isMyLife)
		return {} // (if relevant) Q to update via system avatar pipeline
	const { id, type, vectorstoreId: bot_vectorstore_id, } = Bot
	const {
		greetings: discardGreetings, // recompiled
		instructions: discardInstructions, // from template
		mbr_id, // no modifications allowed
		model, // linked to llm provider
		name, // no modifications allowed
		type: discardType, // no modifications allowed
		toolOptions: discardToolOptions, // uses own pipeline
		tools: discardTools, // uses own pipeline
		toolsOverride: discardToolsOverride, // uses own pipeline
		version: discardVersion, // template-driven
		...allowedBotData
	} = botData
	let changedNodes
	if(!Bot.isProxy){ /* internal bot instruction check */
		changedNodes = [...Bot.instructionNodes]
			.filter(node=>
					node in allowedBotData
				&&	JSON.stringify(allowedBotData[node])!==JSON.stringify(Bot[node])
			)
		if(changedNodes?.length) // greetings may embed instruction nodes, e.g. bot_name
			allowedBotData.greetings = factory.botGreetings(type, { ...Bot.bot, ...allowedBotData, })
	}
	await factory.updateBot({...allowedBotData, id, type, }) // write to database
	if(changedNodes?.length && Bot.conversation_id){ // write conversation message
		const updates = changedNodes
			.map(node=>{
				let value = allowedBotData[node]
				value = typeof value === 'object'
					? Array.isArray(value)
						? value.join(', ')
						: JSON.stringify(value)
					: value
				return Bot.instructionNodeLabel(node) + value
			})
			.filter(Boolean)
			.join('\n')
		await llm.addSystemMessage(Bot.conversation_id, updates)
			.catch(err=>console.warn('mBotUpdate::system message not saved to conversation', err))
	}
	return allowedBotData
}
/**
 * Sends Conversation instance with prompts for LLM to process, updating the Conversation instance before returning `void`.
 * @todo - create actor-bot for internal chat? Concern is that API-assistants are only a storage vehicle, ergo not an embedded fine tune as I thought (i.e., there still may be room for new fine-tuning exercise); i.e., micro-instructionsets need to be developed for most. Unclear if direct thread/message instructions override or ADD, could check documentation or gpt, but...
 * @todo - would dynamic event dialog be handled more effectively with a callback routine function, I think so, and would still allow for avatar to vet, etc.
 * @module
 * @param {Conversation} Conversation - MyLife Conversation instance
 * @param {boolean} allowSave - Whether to save the conversation, defaults to `true`
 * @param {LLMServices} llm - The LLMServices instance
 * @param {AgentFactory} factory - Agent Factory object required for function execution
 * @param {Object} Avatar - Avatar object
 * @returns {Promise<void>} - Alters Conversation instance by nature
 */
/**
 * Records that a request was passed to another bot: a short `assistant` note in the LLM conversation, and the request plus note in the stored conversation. The stored pair gets its own `exchangeId` so it is not returned to the member as a reply to the current exchange.
 * @module
 * @param {Conversation} Conversation - The passing bot's conversation
 * @param {Object} passedTo - `{ botId, name, type, }` of the bot the request was passed to
 * @param {string} request - The member's message
 * @param {boolean} allowSave - Whether to persist
 * @param {LLMServices} llm - LLM services
 * @param {AgentFactory} factory - Factory
 * @returns {Promise<void>}
 */
async function mRecordPassedRequest(Conversation, passedTo, request, allowSave, llm, factory){
	const { thread_id, } = Conversation
	const { botId, name, type, } = passedTo
	const note = `This request was passed to ${ type } bot "${ name }" (id: ${ botId })`
	await llm.addAssistantMessage(thread_id, note)
	const exchangeId = factory.newGuid
	const created_at = Date.now()
	const messages = [
		{ content: request, created_at, role: 'member', },
		{ content: note, created_at: created_at + 1, role: 'assistant', },
	]
	messages.forEach(message=>Conversation.addMessage(new Message({ ...message, exchangeId, id: factory.newGuid, thread_id, }, Conversation.Bot, Conversation.type)))
	if(allowSave)
		Conversation.save() // no `await`
	console.log(`Bot::chat recorded: ${ note }`)
}
async function mCallLLM(Conversation, allowSave=true, llm, factory, Avatar){
    const { Bot, llmProvider, originalPrompt, processStartTime=Date.now(), prompt, thread_id, } = Conversation
	if(!llmProvider?.model?.length)
		throw new Error('No `llmProvider` model found in Conversation for `mCallLLM`.')
    if(!thread_id?.length)
        throw new Error('No Conversation found for `mCallLLM`.')
	if(!prompt?.length)
		throw new Error('No `prompt` found in Conversation for `mCallLLM`.')
    const responses = await llm.getLLMResponse(thread_id, llmProvider, prompt, factory, Avatar, Bot)
	if(!responses?.length)
		return typeof responses==='boolean'
			? responses
			: false
    responses
		.sort((mA, mB)=>(mB.created_at-mA.created_at))
	Conversation.addMessage({
		content: prompt,
		created_at: processStartTime,
		exchangeId: Conversation.exchangeId,
		id: factory.newGuid,
		originalPrompt,
		role: 'member',
		thread_id,
	})
	Conversation.addMessages(responses)
	if(allowSave)
		Conversation.save() // no `await`
}
/**
 * Sends Conversation instance with prompts for proxy agent to process, updating the Conversation instance.
 * @param {Conversation} Conversation - The Conversation instance to mutate
 * @param {boolean} allowSave - Whether to save the conversation, defaults to `true`
 * @param {AgentFactory} factory - The Factory instance
 * @param {Object} card - The card data
 */
async function mCallProxy(Conversation, allowSave=true, factory, card){
	const { skills, url, } = card
	if(!url?.length)
		throw new Error('Proxy Agent cannot process this card, no compatible skills found.')
	const { originalPrompt, processStartTime=Date.now(), prompt, } = Conversation
	const messageId = crypto.randomUUID()
	Conversation.addRun(messageId)
	const sendPrompt = prompt
		?? originalPrompt
	if(!sendPrompt?.length)
		throw new Error('No prompt found for Proxy Agent.')
	const body = {
		kind: 'message',
		messageId,
		role: 'user',
		parts: [
			{ kind: 'text', text: sendPrompt },
		],
	}
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	})
	if(!response.ok)
		throw new Error(`Proxy Agent request failed with status ${ response.status }: ${ response.statusText }`)
	const responseData = await response.json()
	const { kind, messageId: _messageId, parts, } = responseData
	if(kind!=='message' || _messageId!==messageId)
		throw new Error('Invalid or mismatched response from Proxy Agent.')
    const botResponses = parts.map(part=>({
		content: part.text,
		created_at: processStartTime,
		role: 'assistant',
		run_id: messageId,
		thread_id: Conversation.thread_id,
	}))
	Conversation.addMessage({
		content: prompt,
		created_at: processStartTime,
		exchangeId: Conversation.exchangeId,
		id: factory.newGuid,
		originalPrompt,
		role: 'member',
		run_id: messageId,
		thread_id: Conversation.thread_id,
	})
	Conversation.addMessages(responses)
	if(allowSave)
		Conversation.save() // no `await`
}
/**
 * Create a new conversation.
 * @async
 * @module
 * @param {string} type - Type of conversation: chat, experience, dialog, inter-system, system, etc.; defaults to `chat`
 * @param {string} form - Form of conversation: system-avatar, member-avatar, etc.; defaults to `system-avatar`
 * @param {string} Bot - The Bot instance
 * @param {string} conversation_id - The conversation id
 * @param {Object} llmProvider - The properties for the llm agent: { *model, *provider, *type, version, }
 * @param {LLMServices} llm - The LLMServices instance
 * @param {AgentFactory} factory - Agent Factory object
 * @param {string} prompt - The prompt for the conversation (optional)
 * @param {Message[]} messages - The array of messages to seed the conversation
 * @param {string} mbr_id_Override - The member id to use for conversation (optional)
 * @returns {Conversation} - The conversation object
 */
async function mConversationStart(type='chat', form='system', Bot, conversation_id, llmProvider, llm, factory, prompt, messages, mbr_id_Override){
	const { mbr_id: mbr_id_innate, newGuid: id, } = factory
	const mbr_id = mbr_id_Override
		?? mbr_id_innate
	// on start, read in the correct bot "prompt" from personalized instructions or local variables (when system)
	// ensure (or create) messages array with system prompt for new chat variants after deprecation of `prompts`
	const metadata = {
			botId: Bot.id,
			conversation_id: id,
			mbrId: mbr_id,
		},
		processStartTime = Date.now(),
		thread = (form!=='proxy')
			? await llm.conversation(conversation_id, Bot, messages, { metadata, })
			: null
	return new Conversation(
		{
			form,
			id,
			mbr_id,
			prompt,
			processStartTime,
			type,
		},
		factory,
		Bot,
		llmProvider,
		thread,
	)
}
/**
 * Deletes thread and conversation (optional) from LLM and Cosmos, respectively.
 * @param {Conversation} Conversation - The Conversation instance
 * @param {boolean} localDelete - Whether to delete conversation from Cosmos, defaults to `false`
 * @param {LLMServices} llm - The LLMServices instance
 * @param {AgentFactory} factory - The Factory instance
 * @returns {Promise<boolean>} - `true` if successful
 */
async function mDeleteChat(Conversation, localDelete=false, llm, factory){
	const { id, thread_id, } = Conversation
	await llm.deleteConversation(thread_id) // delete thread from LLM, temporary conversation with Q (or other)
	if(localDelete)
	    factory.deleteItem(id) // no await
    return true
}
/**
 * Initializes the provided BotAgent instance.
 * @async
 * @module
 * @param {BotAgent} BotAgent - The BotAgent to initialize
 * @param {Bot[]} bots - The array of bots (empty on init)
 * @param {Avatar} Avatar - The Avatar instance
 * @param {AgentFactory} factory - The factory instance
 * @param {LLMServices} llm - The LLMServices instance
 * @returns {void}
 */
async function mInit(BotAgent, bots, Avatar, factory, llm){
	const { teams, vectorstoreId, } = BotAgent
	bots.push(...await mInitBots(vectorstoreId, Avatar, factory, llm, teams))
	if(factory.isMyLife){
		BotAgent.setActiveBot()
		return
	}
	const defaultTeam = BotAgent.team()
	await BotAgent.setActiveTeam(defaultTeam?.id, true) // also sets active bot based on team
}
/**
 * Initializes active bots based upon criteria.
 * @param {string} vectorstore_id - The Vectorstore id
 * @param {Avatar} Avatar - The Avatar instance
 * @param {AgentFactory} factory - The MyLife factory instance
 * @param {LLMServices} llm - The LLMServices instance
 * @returns {Bot[]} - The array of activated and available bots
 */
async function mInitBots(vectorstore_id, Avatar, factory, llm, teams=[]){
	let bots = await factory.bots(Avatar?.id)
	if(bots?.length){
		bots = bots.map(botData=>{
			botData.vectorstore_id = vectorstore_id
			botData.object_id = Avatar.id
			return new Bot(botData, llm, factory)
		})
	} else {
		if(factory.isMyLife)
			throw new Error('MyLife custom or proxy bots not implemented')
		const team = teams
			.find(t=>t.name===mDefaultTeam)
		const botTypes = [...mRequiredBotTypes, ...team?.defaultTypes ?? []]
		bots = await Promise.all(
			botTypes.map(async type=>{
				const botData = {
					object_id: Avatar.id,
					type,
				}
				if(type.includes('avatar'))
					botData.bot_name = Avatar.nickname
				const Bot = await mBotCreate(Avatar.id, vectorstore_id, botData, llm, factory)
				return Bot
			})
		)
		Avatar.setupComplete = true
	}
	return bots
}
/**
 * Migrates LLM thread/memory to new one, altering Conversation instance when available.
 * @param {Bot} Bot - Bot instance
 * @param {LLMServices} llm - The LLMServices instance
 * @param {boolean} saveConversation - Whether to save the conversation immediately, defaults to `false`
 * @returns {Promise<Boolean>} - Whether or not operation was successful
 */
async function mMigrateChat(Bot, llm, saveConversation=false){
    /* constants and variables */
    const { conversation, id: botId, mbr_id, thread_id, type: botType, } = Bot
    if(!thread_id?.length)
        return false
    const metadata = {
		botId,
		mbrId: mbr_id,
		previousConversationId: thread_id,
	}
	const options = { compactionThreshold: mCompactionThreshold, deleteSource: true, exchangeFidelity: mExchangeFidelity, forceNew: true, metadata, }
	const newConversation = await llm.conversation(thread_id, Bot, undefined, options)
    /* create new conversation and migrate */
    if(conversation){
        conversation.setThread(newConversation)
        if(saveConversation)
            conversation.save() // no `await`
    }
    Bot.setThread(newConversation.id) // autosaves `thread_id`, no `await`
    console.log(`chat migrated::from ${ thread_id } to ${ newConversation.id }`, botType)
	return true
}
/* exports */
export default BotAgent