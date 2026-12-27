/* imports */
import { EventEmitter } from 'events'
import { Marked } from 'marked'
/* module constants */
const mBeing = `story`,
    mShareGratitude = `Thank you for letting us share this narrative with you! I hope you enjoyed it as much as I did.`,
    mShareScopes = ['group', 'members', 'private', 'public'],
    mVersion = 1.00
class Campaign extends EventEmitter {
    #activate = false
    #being = 'campaign-instance'
    #campaign
    #closed
    #connect = false
    #factory
    #id
    #name
    #container = process.env.MYLIFE_DB_CONTAINER_NAME_CAMPAIGNS
    #partitionKey = 'campaign_id'
    #partitionKeyValue
    #platform
    #reports = []
    #sessionId
    #variables
    constructor(factory, sessionId){
        super()
        this.#factory = factory
        this.#id = factory.newGuid
        this.#sessionId = sessionId
    }
    /* public functions */
    /**
     * Called by `mFunction_campaignInitialize` in `tools.mjs` to initialize the campaign instance for the campaign tool function. This is where any campaign-specific initialization logic would go, such as setting up the initial state of the campaign, creating any necessary datacore entries, etc.
     * @param {string} aid - The campaign id (aid) to initialize
     * @param {string} adaid - The campaign ad id (adaid) to initialize
     * @returns {Promise<Campaign>} - The initialized campaign instance
     */
    async init(aid, adaid){
        this.#name = `campaign-instance_${ aid }_${ adaid }_${ this.mbr_id }`
        this.#partitionKeyValue = aid
        const { platforms, ...campaign } = await this.#factory.campaign(aid) ?? {}
        this.#campaign = campaign
        this.#closed = false
        this.#platform = platforms?.[adaid]
        this.#variables = {
            ...this.#campaign?.variables,
            ...this.#platform?.variables,
        }
        await this.#factory.campaignInstanceCreate(this) // save imprint
        return this
    }
    async campaignActivate(report){
        if(this.#closed)
            return
        this.#reports.push(report)
        this.#activate = true
        await this.save()
    }
    async campaignClose(report){
        if(this.#closed)
            return
        this.#closed = true
        this.#reports.push(report)
        this.save() // no await
    }
    async campaignConnect(report){
        if(this.#closed)
            return
        this.#reports.push(report)
        this.#connect = true
        await this.save()
    }
    async campaignInitialize(report){
        if(this.#closed)
            return
        if(!this.#reports.length)
            this.#reports.push(report)
        await this.save()
    }
    async save(){
        await this.#factory.campaignInstanceSave(this)
    }
    /* getters/setters */
    get being(){
        return this.#being
    }
    get campaign(){
        return this.#campaign
    }
    get campaign_id(){
        return this.#campaign.campaign_id
    }
    get closed(){
        return this.#closed
    }
    get core(){
        const obj = {
            aid: this.#partitionKeyValue,
            adaid: this.platform?.id,
            being: this.being,
            campaign: this.campaign,
            campaign_id: this.campaign_id,
            cid: this.id,
            id: this.id,
            name: this.#name,
            platform: this.platform,
            reports: this.reports,
            variables: this.variables,
        }
        return obj
    }
    get id(){
        return this.#id
    }
    get mbr_id(){
        return this.#factory.mbr_id
    }
    get newGuid(){
        return this.#factory.newGuid
    }
    get platform(){
        return this.#platform
    }
    get reports(){
        return this.#reports
    }
    get sessionId(){
        return this.#sessionId
    }
    set sessionId(sid){
        if(typeof sid === 'string' && sid.length && sid !== this.#sessionId) // KOA ctx.sessionId token
            this.#sessionId = sid
    }
    get variables(){
        return this.#variables
    }
}
/**
 * @class - Consent
 * @extends EventEmitter
 * @description A `Consent` is a class that represents a consent object in the datacore or vectorstore, referenced by a consent-agent intelligence to inform outgoing processes on whether the content suggested in the request or response is allowable.
 */
class Consent extends EventEmitter {
    constructor(obj) {
        super()
        Object.assign(this, obj)
    }
    //  public functions
    async allow(_request){
        //	this intends to evolve in near future, but is currently only a pass-through with some basic structure alluding to future functionality
        return true
    }
}
class Conversation extends EventEmitter {
    #activeExchangeId
    #being='chat'
    #Bot
    #exchanges = new Set() //  utilized for tracking exchanges related to conversation
    #factory
    #form
    #id
    #llmProvider
    #mbr_id
    #messages = []
    #saved = false
    #savedMessages = new WeakSet()
    #saving = Promise.resolve()
    #thread
    #threads = new Set()
    #type
    constructor(obj, factory, Bot, llmProvider, thread){
        if(!factory || !llmProvider)
            throw new Error('Factory and LLM properties required')
        super()
        const {
            form='system-avatar',
            id,
            mbr_id,
            type='chat',
            ..._obj
        } = obj
        this.#factory = factory
        this.#thread = thread
        this.#Bot = Bot
        this.#form = form
        this.#id = id ?? this.#factory.newGuid
        this.#llmProvider = llmProvider
        this.#mbr_id = mbr_id ?? this.#factory.mbr_id
        this.name = `conversation_${ this.#mbr_id }_${ this.#id }`
        this.#type = type
        Object.assign(this, _obj)
    }
    /* public functions */
    /**
     * Adds a `Message` instances to the conversation.
     * @public
     * @param {Object|Message} message - Message instance or object data to add
     * @returns {Object[]} - The updated messages array
     */
    addMessage(message){
        const { id, } = message
        if(this.#messages.find(message=>message.id===id))
            return this.messages
        if(!(message instanceof Message)){
            if(typeof message!=='object')
                message = { content: message, }
            message.exchangeId = this.exchangeId
            message = new Message(message, this.Bot, this.type)
        }
        this.#messages = [message, ...this.messages]
        return this.messages
    }
    /**
     * Adds an array of `Message` instances to the conversation.
     * @public
     * @param {Object[]} messages - Array of messages to add
     * @returns {Object[]} - The updated messages array
     */
    addMessages(messages){
        messages.forEach(message =>this.addMessage(message))
        return this.messages
    }
    /**
     * Adds a conversation id to the conversation archive
     * @param {string} conversation_id - The conversation id to add to thread
     * @returns {void}
     */
    addThread(conversation_id){
        this.#threads.add(conversation_id)
    }
    /**
     * Starts an exchange within the conversation by exchange id, or defaults to new guid
     * @param {string} exchangeId - The exchange id (uuid) to start, or defaults to new guid if not provided
     * @returns {void}
     */
    exchangeStart(exchangeId=this.#factory.newGuid){
        this.#activeExchangeId = exchangeId
        this.#exchanges.add(exchangeId)
    }
    /**
     * Get the message by id, or defaults to last message added.
     * @public
     * @param {Guid} messageId - The message id
     * @returns {Message} - The `Message` instance
     */
    getMessage(messageId){
        const Message = messageId?.length
            ? this.getMessages().find(message=>message.id===messageId)
            : this.message
        return Message
    }
    /**
     * Get the messages for the conversation.
     * @public
     * @param {boolean} condensed - Whether or not to return a condensed version of the messages, defaults to `true` which will prune messages for frontend consumption
     * @param {boolean} agentOnly - Whether or not to get only agent messages
     * @param {boolean} currentExchangeOnly - Whether or not to get only messages from the current exchange; defaults to `false` will return all exchanges
     * @param {string} conversation_id - The conversation id to get messages for (optional)
     * @param {string} exchangeId - The exchange id to get messages for (optional)
     * @param {boolean} chronological - Whether or not to return messages in chronological order, defaults to `true`, oldest first
     * @returns {Message[]} - The messages array
     */
    getMessages(condensed=false, agentOnly=true, currentExchangeOnly=true, conversation_id, exchangeId, chronological=true, processingStartTime=Date.now()){
        let messages = this.messages
        const trace = new Error().stack
        if(agentOnly)
            messages = messages.filter(message=>['member', 'user'].indexOf(message.role) < 0)
        if(currentExchangeOnly)
            if(this.#activeExchangeId?.length)
                messages = messages.filter(message=>message.exchangeId===this.exchangeId)
            else if(this.#exchanges.size)
                messages = messages.filter(message=>message.exchangeId===[...this.#exchanges][this.#exchanges.size-1]) // get last <uuid> in set
        if(conversation_id?.length)
            messages = messages.filter(message=>message.thread_id===conversation_id)
        if(exchangeId?.length)
            messages = messages.filter(message=>message.exchangeId===exchangeId)
        if(chronological)
            messages = messages.sort((a, b) => a.created_at - b.created_at)
        if(condensed)
            messages = messages.map(message=>message.message)
        return messages
    }
    /**
     * Removes a thread id from the conversation archive
     * @param {string} conversation_id - The conversation id to remove
     * @returns {void}
     */
    removeThread(conversation_id){
        this.#threads.delete(conversation_id)
    }
    /**
     * Sets the thread instance for the conversation.
     * @param {Object} thread - The thread instance
     * @returns {void}
     */
    setThread(thread){
        const { id: thread_id, } = thread
        if(thread_id?.length && thread_id!=this.thread_id){
            this.#threads.add(this.thread_id)
            this.#thread = thread
        }
    }
    /**
     * Saves the conversation to the MyLife Database.
     * @async
     * @returns {void}
     */
    async save(){
        // queued because callers do not await; overlapping saves would send the same messages twice
        this.#saving = this.#saving
            .catch(_=>{})
            .then(async _=>{
                const unsaved = this.messages.filter(message=>!this.#savedMessages.has(message))
                if(this.#saved && !unsaved.length)
                    return
                if(await mSaveConversation(this, unsaved, this.#factory)){
                    unsaved.forEach(message=>this.#savedMessages.add(message))
                    this.#saved = true
                }
            })
        return this.#saving
    }
    /* public getters/setters */
    get being(){
        return this.#being
    }
    get bot_id(){
        return this.#Bot.id
    }
    get botId(){
        return this.bot_id
    }
    get Bot(){
        return this.#Bot
    }
    set Bot(Bot){
        this.#Bot = Bot
    }
    get conversationCore(){
        return {
            bot_id: this.bot_id,
            form: this.form,
            id: this.#id,
            mbr_id: this.mbr_id,
            name: this.name,
            thread: this.thread,
            type: this.type,
        }
    }
    get conversation(){
        return {
            ...this.conversationCore,
            exchanges: [...this.#exchanges],
            exchangeId: this.exchangeId,
            isSaved: this.isSaved,
            llmProvider: this.llmProvider,
            messages: this.messages,
        }
    }
    get conversationCore(){
        return {
            bot_id: this.bot_id,
            form: this.form,
            id: this.#id,
            mbr_id: this.mbr_id,
            name: this.name,
            thread: this.thread,
            type: this.type,
        }
    }
    get conversation(){
        return {
            ...this.conversationCore,
            exchanges: [...this.#exchanges],
            exchangeId: this.exchangeId,
            isSaved: this.isSaved,
            llmProvider: this.llmProvider,
            messages: this.messages,
        }
    }
    get exchangeId(){
        return this.#activeExchangeId
    }
    get form(){
        return this.#form
    }
    get id(){
        return this.#id
    }
    get isSaved(){ //Whether or not the conversation has _ever_ been saved
        return this.#saved
    }
    get llmProvider(){
        return this.#llmProvider
    }
    get mbr_id(){
        return this.#mbr_id
    }
    get message(){ // Get the most recently added message
        return this.messages[0]
    }
    get messages(){
        return this.#messages
    }
    get mostRecentDialog(){ // Gets most recent dialog contribution to conversation
        return this.message.content
    }
    get thread(){
        return this.#thread
    }
    set thread(thread){
        this.setThread(thread)
    }
    get thread_id(){
        return this.thread.id
    }
    get threadId(){
        return this.thread_id
    }
    get threads(){
        return this.#threads
    }
    get type(){
        return this.#type
    }
}
/**
 * Message class
 * @class
 * @param {Object} obj - The object to construct the message from
 */
class Message extends EventEmitter {
    #being='message'
    #Bot
    #content
    #role
    #type
    constructor(obj, Bot, type='chat'){
        super()
        const { content, message, role='system', type: discardType, ..._obj } = obj
        this.#Bot = Bot
        this.#role = role
        this.#type = type
        try{
            _obj.created_at ??= Date.now()
            Object.assign(this, _obj)
            this.#content = mAssignContent(content ?? message ?? obj) ?? ''
        } catch(e){
            this.#content = ''
        }
    }
    /* getters/setters */
    get being(){
        return this.#being
    }
    get Bot(){
        return this.#Bot
    }
    get content(){
        return this.#content
    }
    set content(_content){
        try{
            this.#content = mAssignContent(_content)
        } catch(e){}
    }
    get message(){
        return mPruneMessage(this, this.#type, this.Bot.id, this.Bot.type)
    }
    /**
     * Get the message in micro format for storage.
     * @returns {Object} - The message in micro format
     */
    get messageCore(){
        return {
            content: this.content,
            created_at: this.created_at ?? Date.now(),
            exchangeId: this.exchangeId,
            id: this.id,
            response_id: this.response_id,
            role: this.role,
        }
    }
    get role(){
        return this.#role
    }
    get type(){
        return this.#type
    }
}
/**
 * @class - File
 * @extends EventEmitter
 * @description A `File` is a class that represents a file in the datacore or vectorstore
 */
class File extends EventEmitter {
    #contents   //  utilized _only_ for text files
    constructor(_obj) {
        super()
        Object.assign(this, _obj)
    }
    //  public functions
    async init(){
        //  self-validation
        if(!this.contents && this.type=='text')
            throw new Error('No contents provided for text file; will not store')
    }
    //  public getters/setters
    //  private functions
}
/**
 * @class - Item
 * @extends EventEmitter
 * @description An `Item` is the root class for `story` beings in the datacore. `Story` currently is extended by `Memory` and `Entry` classes. These classes by design have access to private intelligence based upon incoming parameters or the initial generating request bot.
 */
class Item extends EventEmitter {
    #additionalProperties
    #assistantType
    #availableTypes=['entry', 'memory']
    #avatar
    #being
    #complete=false
    #content
    #created=Date.now()
    #form
    #id
    #immutableFields=['availableTypes', 'being', 'complete', 'id', 'item', 'itemCore', 'mbr_id', 'name', 'type', 'unsavedDuration', 'version'] // **note**: Avatar.populateObject() will prevent overwriting functions
    #lastSaved
    #mbr_id
    #name
    #summary
    #type
    #version
    /**
     * @constructor
     * @param {Object} item - Data object (optional)
     * @param {Avatar} avatar - The Member Avatar instance
     */
    constructor(item, avatar){
        if(!avatar)
            throw new Error('Avatar required')
        if(avatar.isMyLife)
            throw new Error('MyLife cannot create stories')
        if(!item?.summary?.length)
            throw new Error('Item requires a summary')
        super()
        this.#avatar = avatar
        item = this.#avatar.sanitize(item)
        const {
            assistantType,
            being,
            complete,
            content,
            form,
            id=this.#avatar.newGuid,
            mbr_id,
            name,
            summary='',
            type,
            version=mVersion,
            ...additionalProperties
        } = item
        this.#additionalProperties = additionalProperties
        this.#being = being
            ?? mBeing
        this.#content = content
        this.#form = form
        this.#id = id
        this.#mbr_id = avatar.mbr_id
        this.#summary = summary
        this.#type = type
        this.#version = version
        this.#avatar.populateObject(this, this.#additionalProperties)
        this.#assistantType = assistantType
            ?? this.#avatar.getAssistantType(form, type)
        this.#name = `${ this.type }_${ this.title ?? 'Untitled' }_${ this.mbr_id }_${ this.id }`
    }
    /* public functions */
    allowedType(type){
        return this.#availableTypes.includes(type)
    }
    async create(){
        await this.#avatar.itemCreate(this.item)
        this.#lastSaved = Date.now()
        return true
    }
    /**
     * Save the item to the datacore, and updates the next mechanical version.
     * @returns {Promise<boolean>} - Returns true if save was successful, false if an error occurred
     */
    async save(){
        try {
            this.#lastSaved
                ? await this.update(this.item)
                : await this.create()
        } catch(err) {
            console.log('Error saving item:', err)
            return false
        }
        this.#lastSaved = Date.now()
        return true
    }
    /**
     * Update the item with valid new data.
     * @param {Object} data - Data object to update instance
     * @param {boolean} save - Save the item after update, default: `true`
     * @returns {Promise<void>}
     */
    async update(data, save=true){
        const clean = { ...data, }
        delete clean.itemId
        if(data!==this.item)
            this.#avatar.populateObject(this, clean, this.#immutableFields)
        if(save)
            await this.#avatar.itemUpdate({...clean, id: this.id, })
        this.updateVersion()
    }
    /**
     * Update the item version.
     * @param {boolean} system - Update the system version (default: true)
     * @returns {void}
     */
    updateVersion(system=true){
        if(system)
            this.#version += 0.10
        else
            this.#version = Math.floor(this.#version) + 1.0
    }
    /* getters/setters */
    get availableTypes(){
        return this.#availableTypes
    }
    get assistantType(){
        return this.#assistantType
    }
    get being(){
        return this.#being
    }
    get complete(){
        return this.#complete
    }
    get content(){
        return this.#content
    }
    set content(value){
        if(typeof value==='string' && value?.length)
            this.#content = value
    }
    get form(){
        return this.#form
    }
    set form(value){ /* @stub - currently no gates on form */
        this.#form = value
    }
    get id(){
        return this.#id
    }
    get itemCore(){
        return {
            assistantType: this.assistantType,
            being: this.being,
            complete: this.complete,
            content: this.content,
            form: this.form,
            id: this.id,
            mbr_id: this.mbr_id,
            name: this.#name,
            summary: this.summary,
            type: this.type,
            version: this.version,
        }
    }
    get item(){
        return {
            ...this.#additionalProperties,
            ...this.itemCore,
        }
    }
    get mbr_id(){
        return this.#mbr_id
    }
    get summary(){
        return this.#summary
    }
    set summary(value){
        if(typeof value==='string' && value?.length){
            this.#summary = value
            this.updateVersion()
        }
    }
    /**
     * Gets time since last object save in milliseconds.
     * @getter
     * @returns {number} - Time since last save
     */
    get unsavedDuration(){
        return Date.now()-(this.#lastSaved ?? this.#created)
    }
    get type(){
        return this.#type
    }
    set type(value){
        if(this.allowedType(value))
            this.#type = value
    }
    get version(){
        return this.#version
    }
}
class Action extends Item {
    #availableForms=['environmental', 'personal', 'political', 'relational', 'social', 'other']
    constructor(item, avatar){
        item.being = 'action'
        item.type = 'action'
        super(item, avatar)
    }
}
class Entry extends Item {
    constructor(item, avatar){
        item.being = 'story'
        item.type = 'entry'
        super(item, avatar)
    }
}
class Memory extends Item {
    constructor(item, avatar){
        item.being = 'story'
        item.type = 'memory'
        super(item, avatar)
    }
}
class Stance extends Item {
    #availableTypes=['issue', 'personal', 'relational', 'value', 'other']
    /* unique fields: #backgrounds, #conviction, #emotional_intensity */
    constructor(item, avatar){
        item.being = 'stance'
        item.type ??= 'personal'
        super(item, avatar)
    }
    /* public functions */
    allowedType(type){
        return this.#availableTypes.includes(type)
    }
}
class Issue extends Stance {
    /* unique fields: #geography, #issue, #values */
    constructor(item, avatar){
        item.type = 'issue'
        super(item, avatar)
    }
}
class Value extends Stance {
    constructor(item, avatar){
        item.type = 'value'
        super(item, avatar)
    }
}
/* Share classes */
/**
 * @class - Share
 * @extends EventEmitter
 * @description A `Share` is a class that represents a shared item in the datacore. This class represents the sharing of an `Item` within a given scope enum: [Group, Members, Private, Public].
 */
class Share extends EventEmitter {
    #acceptWarnings=false
    #anonymous
    #being='share'
    #characters
    #conclusion
    #conversation
    #currentScene // index of current scene in `scenes` array
    #group
    #guessable
    #guesses=0
    #header=false
    #id
    #initialized=false
    #instanceId
    #itemId
    #mbr_id
    #phaseOfLife
    #pov // point-of-view; enum: [1,2,3,4] **note** 4=first-person plural (we); first could reference personal pronouns
    #restrictions // NL requirements for viewing
    #scenes // array of scenes
    #scope // enum: [group, members, private, public]
    #summary // filled out in init()
    #title
    #type // enum: [entry, memory]
    #warnings
    #variables={} // variables (key/value) relevant to memory share
    #voice
    /**
     * @constructor
     * @param {Object} share - The Share data core object
     * @returns {Share}
     */
    constructor(share){
        const { anonymous=true, conclusion, group, guessable=false, id, instanceId=this.id & Date.now().toString(), itemId, mbr_id, pov, restrictions, scope='private', title, type='memory', voice, } = share
        if(!mbr_id || !id || !itemId)
            throw new Error('Member and item id required')
        super()
        this.#anonymous = anonymous
        this.#conclusion = conclusion
        this.#guessable = guessable
        this.#group = group
        this.#id = id
        this.#instanceId = instanceId
        this.#itemId = itemId
        this.#mbr_id = mbr_id
        this.#pov = pov
        this.#restrictions = restrictions
        this.#scope = scope
        this.#restrictions = restrictions
        this.#title = title
        this.#type = type
        this.#voice = voice
        return this
    }
    /* private functions */
    #sceneExists(){
        return this.#currentScene < this.scenes.length
    }
    /* public functions */
    /**
     * Initialize the share with the filled Share instance. This is the sanitized version of the Item.
     * @param {Object} shareData - The secondary share data
     * @returns {Promise<Share>}
     */
    init(shareData){
        if(!this.#header)
            return
        const { characters, Conversation, scenes, } = shareData
        if(!Array.isArray(scenes) || !scenes?.length)
            throw new Error('Scenes required')
        this.#characters = characters
        this.#conversation = Conversation
        this.#scenes = scenes
        this.#currentScene = 0
        this.#initialized = true
        return this
    }
    /**
     * Accept the warnings for the share.
     * @param {boolean} acceptance - Acceptance of warnings
     * @returns {void}
     */
    acceptWarnings(){
        this.#acceptWarnings = true
        return this.#acceptWarnings
    }
    /**
     * Add a variable to the share.
     * @param {Object} obj - Key/Value pair of variables to add to the share
     * @returns {void}
     */
    addVariable(obj){
        this.#variables = {
            ...this.#variables,
            ...obj,
        }
    }
    async create(){
        
    }
    /**
     * Validate guess of Member name based on the input.
     * @param {string} input - The input to validate against the Member name
     * @returns {boolean}
     */
    guessMember(input){
        this.#guesses++
        if(this.#guessable && this.#guesses<=3)
            return mValidateGuess(this.#variables.memberName, input)
        return false
    }
    async play(input){
        if(!this.warningsAccepted)
            return this.share
        if(input?.length)
            this.#conversation.addMessage({
                content: input,
                created_at: Date.now(),
                role: 'member',
            })
        if(!this.#sceneExists())
            return {
                ...this.share,
                instructions: `stopShare`,
                scene: this.stop()
            }
        const scene = this.currentScene
        this.#conversation.addMessage({
            content: scene,
            created_at: Date.now(),
            role: 'agent',
        })
        this.#currentScene++
        return scene
    }
    /**
     * Save the Conversation to the member's datacore.
     * @param {Object} data - Data object describing fields to be saved (optional), defaults to allowable fields
     * @returns {Promise<void>}
     */
    async save(){
        if(this.#conversation)
            this.#conversation.save()
    }
    /**
     * Stop the share, ending the conversation, save if complete.
     * @returns {void}
     */
    stop(){
        if(!this.#sceneExists())
            this.save()
        if(this.#conversation)
            this.#conversation.removeThread(this.#conversation.thread_id)
        this.#conversation = null
        return mShareGratitude
    }
    triggerWarnings(){
        return this.#warnings
    }
    /**
     * Update the share with valid new data.
     * @param {Object} data - Data object to update instance
     * @param {boolean} save - Save the share after update, default: `true`
     * @returns {Promise<void>}
     */
    async update(data, save=true){
        delete data.shareId
        // this.#item.avatar.populateObject(this, data)
        if(save)
            await this.save(data)
    }
    /* getters/setters */
    get anonymous(){
        return this.#anonymous
    }
    get conclusion(){
        return this.#conclusion
    }
    get conversation(){
        return this.#conversation
    }
    set conversation(Conversation){
        this.#conversation = Conversation
    }
    get currentScene(){
        return this.scenes?.[this.#currentScene]
    }
    get guessable(){
        return this.#guessable
    }
    get header(){
        if(this.#header)
            return this.share
    }
    set header(headerData){
        const { preparedSummary, summary, warnings, variables, } = headerData
        this.#summary = preparedSummary
            ?? summary
            ?? 'No summary provided'
        this.#warnings = warnings
        if(variables && typeof variables==='object' && !Array.isArray(variables))
            this.addVariable(variables)
        this.#header = true
    }
    get id(){
        return this.#id
    }
    get initialized(){
        return this.#initialized
    }
    get instanceId(){
        return this.#instanceId
    }
    get itemId(){
        return this.#itemId
    }
    get mbr_id(){
        return this.#mbr_id
    }
    get pov(){
        return this.#pov
    }
    get previousScene(){
        const sceneIndex = this.#currentScene > 0
            ? this.#currentScene-1
            : 0
        return this.scenes?.[sceneIndex]
    }
    get restrictions(){
        return this.#restrictions
    }
    get scenes(){
        return this.#scenes
    }
    set scenes(value){
        if(Array.isArray(value))
            this.#scenes = value
    }
    get share(){
        const response = {
            acceptWarnings: this.#acceptWarnings,
            anonymous: this.anonymous,
            guessable: this.guessable,
            id: this.instanceId,
            itemId: this.itemId,
            scope: this.scope,
            shareId: this.id,
            title: this.title,
            type: this.type,
            warnings: this.warnings,
        }
        if(!this.#anonymous)
            response.variables = this.#variables
        return response
    }
    get scope(){
        return this.#scope
    }
    set scope(value){
        if(mShareScopes.indexOf(value)!==-1)
            this.#scope = value
    }
    get summary(){
        return this.#summary
    }
    get title(){
        return this.#title
    }
    get type(){
        return this.#type
    }
    get voice(){
        return this.#voice
    }
    get warnings(){
        return this.#warnings
    }
    get warningsAccepted(){
        if(!this.header) // warnings not yet created
            return false
        else if(!this.#warnings?.length)
            return true
        else
            return this.#acceptWarnings
    }
}
/* export functions */
/**
 * Instantiates a new item and returns the item object.
 * @param {object} item - The item data
 * @param {Avatar} Avatar - The Avatar instance
 * @returns {Item} - The item object (or any extender class: Action, Entry, Issue, Memory, Stance, Value)
 */
function createItem(item, Avatar){
    let Item
    const {
        assistantType,
        content,
        form,
        id=Avatar.newGuid,
        summary=content,
        title='New Item',
        type='memory',
    } = item
    item = {
        ...item,
        ...{ // validated fields
            assistantType,
            summary,
            title,
            type,
        },
        ...{ // forced fields
            id,
            mbr_id: Avatar.mbr_id,
            name: `${ type }_${ form }_${ title.substring(0,64) }_${ Avatar.mbr_id }`,
        }
    }
    try {
        switch(type.toLowerCase()){
            case 'action':
                Item = new Action(item, Avatar)
                break
            case 'entry':
                Item = new Entry(item, Avatar)
                break
            case 'issue':
                Item = new Issue(item, Avatar)
                break
            case 'stance':
                Item = new Stance(item, Avatar)
                break
            case 'value':
                Item = new Value(item, Avatar)
                break
            case 'memory':
            default:
                Item = new Memory(item, Avatar)
                break
        }
    } catch(error){
        console.log('createItem()::error', error)
    }
    return Item
}
/* module functions */
/**
 * Assigns content (from _message.message) to message object.
 * @module
 * @public
 * @param {any} obj - Element to assign to `content` property
 * @returns {string} - message text content
 */
function mAssignContent(obj){
    const contentErrorMessage = 'No content found.'
    const keyIncludes = ['category', 'content', 'input', 'message', 'text', 'value']
    switch(typeof obj){
        case 'undefined':
            throw new Error(contentErrorMessage)
        case 'object':
            if(Array.isArray(obj)){
                if(!obj.length)
                    throw new Error(contentErrorMessage)
                for(const element of obj){
                    try{
                        const content = mAssignContent(element)
                        return content
                    } catch(e){
                        if(e.message===contentErrorMessage)
                            continue
                    }
                }
                throw new Error(contentErrorMessage)
            }
            for(const key in obj){
                try{
                    if(keyIncludes.includes(key)){
                        const content = mAssignContent(obj[key])
                        return content
                    }
                } catch(e){
                    if(e.message===contentErrorMessage)
                        continue
                }
            }
            throw new Error(contentErrorMessage)
        case 'string':
            if(!obj.trim().length)
                throw new Error(contentErrorMessage)
            return obj.trim()
        default:
            return `${obj}`
    }
}
/**
 * Returns frontend-ready Message object after logic mutation.
 * @module
 * @private
 * @param {string} message - The text of LLM message; can parse array of messages from openAI
 * @param {string} type - The type of message, defaults to chat
 * @param {Guid} activeBotId - The Active Bot id property
 * @param {string} activeBotType - The Active Bot type property, defaults to 'server'
 * @param {number} processStartTime - The time the process started, defaults to function call
 * @returns {Object} - The pruned message object
 */
function mPruneMessage(message, type='chat', activeBotId, activeBotType='server', processStartTime=Date.now()){
    /* parse message */
    let content=''
    const { content: messageContent=message, } = message
    const rLines = /\n{2,}/g
    const rSource = /【.*?\】/gs
    content = Array.isArray(messageContent)
        ? messageContent.reduce((acc, item) => {
            if (item?.type==='text' && item?.text?.value){
                acc += item.text.value + '\n'
            }
            return acc
        }, '')
        : messageContent
    content = content // .replace(rLines, '\n')
        .replace(rSource, '') // remove OpenAI LLM "source" references
    message = new Marked().parse(content)
    const messageResponse = {
        activeBotId,
        agent: activeBotType,
        message,
        response_time: Date.now()-processStartTime,
        type,
    }
    return messageResponse
}

/**
 * Consumes a conversation object and uses supplied factory to (create/)save it to MyLife CosmosDB. Each session conversation is saved as a separate document, and a given thread may span many conversations, so cross-checking by thread_id will be required when rounding up and consolidating summaries for older coversations.
 * @param {Conversation} Conversation - Conversation instance
 * @param {Message[]} unsavedMessages - Messages not yet stored
 * @param {AgentFactory} factory - Factory instance
 * @returns {Promise<boolean>} - `true` if the write succeeded
 */
async function mSaveConversation(Conversation, unsavedMessages, factory){
    const {
        being,
        bot_id,
        form,
        id,
        itemId,
        isSaved=false,
        mbr_id,
        name,
        thread,
        type,
    } = Conversation
    const messages = unsavedMessages
        .map(message=>message.messageCore)
        .reverse() // held newest-first; stored oldest-first
        .sort((a, b)=>a.created_at-b.created_at)
    if(!isSaved){
        const _newConversation = {
            being,
            bot_id,
            form,
            id,
            itemId,
            messages,
            mbr_id,
            name,
            thread,
            type,
        }
        const newConversation = await factory.dataservices.pushItem(_newConversation)
        return !!newConversation
    }
    const updatedConversation = await factory.dataservices.patch(
        id,
        { mbr_id, messages, }
    )
    return !!updatedConversation?.id
}
/**
 * Validate a guess against a Member name.
 * @param {string} memberName - The Member name to validate
 * @param {string} input - The input to validate against Member name
 * @returns {boolean}
 */
function mValidateGuess(memberName, input){
    const nameWords = memberName.trim().toLowerCase().split(/\s+/)
    const inputWords = input.trim().toLowerCase().split(/\s+/)
    if(inputWords.length===1)
        return nameWords.includes(inputWords[0])
    else if(nameWords.length===1)
        return inputWords.includes(nameWords[0])
    else
        return inputWords.every(word =>nameWords.includes(word))
}
/* exports */
export {
    createItem,
    Action,
    Campaign,
    Conversation,
    Entry,
    Issue,
    Item,
	Memory,
    Message,
    Share,
    Stance,
    Value,
}