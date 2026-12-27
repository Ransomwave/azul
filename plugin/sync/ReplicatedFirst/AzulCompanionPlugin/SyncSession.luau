--!strict

--[[
    SyncSession - Class for managing a sync session between the Azul plugin and the daemon.

    Ransomwave 2026
]]

local SyncSession = {}
SyncSession.__index = SyncSession

-- Services
local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")
local ScriptEditorService = game:GetService("ScriptEditorService")

-- Modules
local AzulService = require("./AzulService")
local Enums = require("./Enums")
local InstancePathUtils = require("./InstancePathUtils")
local LegacyFilters = require("./LegacyFilters")
local Logger = require("./Logger")
local PlaceConfig = require("./PlaceConfig")
local Serializer = require("./Serializer")
local SettingsStore = require("./SettingsStore")
local WebSocketClient = require("./WebSocketClient")

type ScriptChangePayload = {
	guid: string,
	path: { string },
	className: string,
	source: string,
}

--- A Studio script edit waiting out its debounce before it's sent
type PendingScriptChange = {
	payload: ScriptChangePayload,
	ready: boolean,
}

type NotificationAction = { Text: string, Activated: () -> () }

export type SyncSession = {
	-- Constructor fields
	plugin: Plugin,
	settingsStore: SettingsStore.SettingsStore,
	config: any,
	ui: any?,

	-- State fields
	syncEnabled: boolean,
	wsClient: WebSocketClient.WebSocketClient?,
	wsUrl: string,
	trackedInstances: { [Instance]: string },
	guidMap: { [string]: Instance },
	usedGuids: { [string]: boolean },
	lastHeartbeat: number,
	patchedSources: { [string]: string },
	lastInstanceUpdate: { [string]: { key: string, t: number } },
	connections: { RBXScriptConnection },
	suppressOutbound: boolean,
	pendingInstanceUpdates: { [string]: any },
	pendingScriptChanges: { [string]: PendingScriptChange },
	pendingDeletes: { [string]: boolean },
	batchingEnabled: boolean,
	batchFlushToken: number,
	placeConfig: { [string]: any },
	syncRules: PlaceConfig.SyncRules,
	listenerAttachedInstances: { [Instance]: boolean },
	handshakeComplete: boolean,
	disconnectRequested: boolean,

	-- Methods
	startSync: (self: SyncSession, suppressInfo: boolean?) -> boolean,
	stopSync: (self: SyncSession, dontRelayDisconnect: boolean?) -> (),
	requestDisconnect: (self: SyncSession) -> (),
	reloadSourcemap: (self: SyncSession) -> (),
	onSettingsScopeChanged: (self: SyncSession, newScope: string) -> (),
	refreshAddress: (self: SyncSession) -> (),
	setAddress: (self: SyncSession, address: string) -> (),
	setPlaceConfigOverridden: (self: SyncSession, isOverridden: boolean) -> (),
	setUI: (self: SyncSession, ui: any) -> (),
	debugPrint: (self: SyncSession, ...any) -> (),
	infoPrint: (self: SyncSession, ...any) -> (),
	notify: (self: SyncSession, text: string, timeout: number?, actions: { NotificationAction }?) -> (),
	startAutoConnect: (self: SyncSession) -> (),
	stopAutoConnect: (self: SyncSession) -> (),
	markPlaceSynced: (self: SyncSession) -> (),

	-- Auto-connect helpers
	_autoConnectThread: thread?,
	_handshakeBindable: BindableEvent?,
	_suppressAutoConnectLogs: boolean?,
}

-- Constants
local DISCONNECT_TIMEOUT = 45 -- Seconds to wait for the Daemon to pack & disconnect; longer than its own 30s pack timeout

--- Daemon and plugin only have to agree on major.minor; patch releases stay compatible.
local function getMajorMinorVersion(version: string): string return version:match("^%d+%.%d+") or version end

local function safeGetNumber(value: any, default: number)
	if type(value) == "number" and value > 0 then return value end
	return default
end

function SyncSession:debugPrint(...)
	if self.config.SILENT_MODE or not self.config.DEBUG_MODE then return end
	print(`[🐛 Azul::{script}]:`, ...)
end

function SyncSession:infoPrint(...) Logger.info("[Azul]:", ...) end

--- Shows a pop-up notification in the UI, if one is attached.
function SyncSession:notify(text: string, timeout: number?, actions: { NotificationAction }?)
	if self.ui then self.ui:Notify(text, timeout, actions) end
end

function SyncSession:setUI(ui) self.ui = ui end

function SyncSession.new(plugin: Plugin, settingsStore: SettingsStore.SettingsStore, config: any): SyncSession
	local self = (setmetatable({}, SyncSession) :: any) :: SyncSession

	self.plugin = plugin
	self.settingsStore = settingsStore
	self.config = config
	self.ui = nil

	self.syncEnabled = false
	self.wsClient = nil
	self.wsUrl = config.DEFAULT_ADDRESS
	self.trackedInstances = {}
	self.guidMap = {}
	self.usedGuids = {}
	self.lastHeartbeat = 0
	self.patchedSources = {}
	self.lastInstanceUpdate = {}
	self.connections = {}
	self.suppressOutbound = false

	self.pendingInstanceUpdates = {}
	self.pendingScriptChanges = {}
	self.pendingDeletes = {}

	self.batchingEnabled = false
	self.batchFlushToken = 0
	self.placeConfig = {}
	self.syncRules = PlaceConfig.parseSyncRules(nil) :: PlaceConfig.SyncRules
	self.listenerAttachedInstances = {}
	self.handshakeComplete = false
	self.disconnectRequested = false

	-- Auto-connect helpers
	self._autoConnectThread = nil
	self._handshakeBindable = Instance.new("BindableEvent")

	local function shouldIncludeInSnapshot(instance)
		if not instance then return false end
		return not AzulService.isExcluded(instance, self.syncRules) or PlaceConfig.isAlwaysSynced(instance)
	end

	local function sendMessage(messageTypeOrPayload: string | { any }, data: any?)
		if not self.wsClient or not self.wsClient.connected then return false end

		local message

		-- If the caller provided a string, wrap it in a message object with the string as the "type" field and the data as the "data" field.
		-- If the caller provided a table, use it directly as the message object.
		if type(messageTypeOrPayload) == "table" then
			message = {}
			for key, value in pairs(messageTypeOrPayload) do
				message[key] = value
			end
		else
			message = {
				type = messageTypeOrPayload,
			}
			for key, value in pairs(data or {}) do
				message[key] = value
			end
		end

		self:debugPrint(`Sending message: {message.type}`)
		local encodeOk, encodedOrErr = pcall(function() return HttpService:JSONEncode(message) end)
		if not encodeOk then
			warn(`[Azul]: Cannot JSON-encode outbound message (type: {tostring(message.type)}): {encodedOrErr}`)
			return false
		end
		return self.wsClient:send(encodedOrErr)
	end

	local function flushOutboundQueues()
		local messages: { [number]: { type: string, data: any } } = {}

		for _, data in pairs(self.pendingInstanceUpdates) do
			table.insert(messages, {
				type = "instanceUpdated",
				data = data,
			})
		end

		for guid, pending in self.pendingScriptChanges do
			if pending.ready then
				table.insert(messages, {
					type = "scriptChanged",
					data = pending.payload,
				})
				self.pendingScriptChanges[guid] = nil
			end
		end

		for guid, shouldSend in pairs(self.pendingDeletes) do
			if shouldSend then
				table.insert(messages, {
					type = "deleted",
					data = {
						guid = guid,
					},
				})
			end
		end

		table.clear(self.pendingInstanceUpdates)
		table.clear(self.pendingDeletes)

		if #messages == 0 then return end

		if self.batchingEnabled and #messages > 1 then
			if #messages > 200 then
				self:debugPrint(`Too many messages ({#messages}) in batch, sending full snapshot instead.`)
				self:reloadSourcemap()
			else
				sendMessage("batch", { messages = messages })
			end
		else
			for _, message in messages do
				sendMessage(message)
			end
		end
	end

	local function scheduleBatchFlush()
		if not self.batchingEnabled then return end

		self.batchFlushToken += 1
		local token = self.batchFlushToken

		task.delay(safeGetNumber(self.config.BATCH_IDLE_WINDOW, 0.1), function()
			if token ~= self.batchFlushToken then return end
			flushOutboundQueues()
		end)
	end

	local function queueInstanceUpdate(data)
		if self.suppressOutbound or not self.syncEnabled then return end
		if not data or not data.guid then return end

		self.pendingInstanceUpdates[data.guid] = data
		scheduleBatchFlush()
	end

	local function queueScriptChange(payload: ScriptChangePayload)
		if self.suppressOutbound or not self.syncEnabled then return end

		local pending: PendingScriptChange = { payload = payload, ready = false }
		self.pendingScriptChanges[payload.guid] = pending

		task.delay(safeGetNumber(self.config.SCRIPT_CHANGE_DEBOUNCE, 0.35), function()
			if not self.syncEnabled or self.suppressOutbound then return end
			-- A newer edit or a daemon patch replaced this change while it waited
			if self.pendingScriptChanges[payload.guid] ~= pending then return end

			pending.ready = true
			scheduleBatchFlush()
		end)
	end

	--- Drops a Studio edit still waiting out its debounce, for a source from the daemon that is newer than it
	local function discardPendingScriptChange(guid: string) self.pendingScriptChanges[guid] = nil end

	local function queueDeletion(guid: string)
		if self.suppressOutbound or not self.syncEnabled then return end
		if not guid or guid == "" then return end

		self.pendingDeletes[guid] = true
		scheduleBatchFlush()
	end

	local outboundSupressDepth = 0
	--- Function to set the outbound suppression state. This is used to prevent sending outbound messages during certain operations.
	local function setOutboundSuppressed(suppressed: boolean)
		self.suppressOutbound = suppressed
		if suppressed then
			outboundSupressDepth += 1
		else
			outboundSupressDepth = math.max(0, outboundSupressDepth - 1)
		end
		self.suppressOutbound = outboundSupressDepth > 0
	end

	local function sendInstanceUpdateDedup(instance)
		if self.suppressOutbound or not self.syncEnabled then return end

		local data = AzulService.instanceToDataDedup(
			instance,
			self.trackedInstances,
			self.guidMap,
			self.usedGuids,
			self.lastInstanceUpdate
		)
		if not data then return end

		local guid = data.guid
		self.trackedInstances[instance] = guid
		self.guidMap[guid] = instance

		queueInstanceUpdate(data)
	end

	local function shouldSync(instance)
		if not instance then return false end
		if not AzulService.isScript(instance) then return false end
		return shouldIncludeInSnapshot(instance)
	end

	local function onScriptChanged(changedScript: Script | LocalScript | ModuleScript)
		if self.suppressOutbound or not shouldSync(changedScript) then return end

		local guid = AzulService.getOrCreateGUID(changedScript, self.trackedInstances, self.guidMap, self.usedGuids)
		local source = ScriptEditorService:GetEditorSource(changedScript)

		-- A patch echoes through several signals; any of them still showing the patched source is that echo
		if self.patchedSources[guid] == source then
			self:debugPrint("Ignoring change (matches daemon patch):", `{changedScript.Parent}.{changedScript.Name}`)
			return
		end
		self.patchedSources[guid] = nil

		local path = InstancePathUtils.getInstancePath(changedScript)
		if not path then return end

		queueScriptChange({
			guid = guid,
			path = path,
			className = changedScript.ClassName,
			source = source,
		})
	end

	local function wipeBuildRoots(instances: { any })
		local rootsSeen = {}

		for _, item in ipairs(instances) do
			local path = item.path
			if type(path) == "table" and #path >= 1 then
				local rootName = path[1]
				if type(rootName) == "string" and rootName ~= "" then rootsSeen[rootName] = true end
			end
		end

		for rootName in pairs(rootsSeen) do
			local rootInstance: Instance? = nil

			local okService, service = pcall(function() return game:GetService(rootName) end)
			if okService and service then
				rootInstance = service
			else
				rootInstance = game:FindFirstChild(rootName)
			end

			if rootInstance then
				if AzulService.isExcluded(rootInstance, self.syncRules) then continue end
				local ok, err = pcall(AzulService.wipeChildren, rootInstance, self.syncRules)
				if not ok then warn(`[Azul]: Failed to wipe children for root container '{rootName}': {err}`) end
			else
				warn(`[Azul]: Destructive build could not find root container '{rootName}', skipping wipe`)
			end
		end
	end

	--- Loads the place config, or returns false after telling the user why syncing with it isn't safe
	local function loadPlaceConfig(): boolean
		local openConfigAction: NotificationAction = { Text = "Open Config", Activated = PlaceConfig.open }

		PlaceConfig.updateTypes()
		local placeConfig, loadError = PlaceConfig.load()
		local syncRules, rulesError = PlaceConfig.parseSyncRules(if placeConfig then placeConfig.sync else nil)
		if not placeConfig or not syncRules then
			warn(`[Azul]: Can't connect, the place config has an error: {loadError or rulesError}`)
			self:notify(
				"To connect, fix the error in the place config. Check the Output for details.",
				15,
				{ openConfigAction }
			)
			return false
		end

		self.placeConfig = placeConfig
		self.syncRules = syncRules
		return true
	end

	--- Returns false after asking the user to move their old filters to the place config, if they customised them
	local function checkLegacyFilters(): boolean
		-- Syncing with other rules than before could delete files of instances that are no longer included
		local legacySnippet = if self.placeConfig.sync == nil
			then LegacyFilters.getSyncSnippet(self.settingsStore)
			else nil
		if legacySnippet then
			warn("[Azul]: Can't connect yet, your custom filters have to be moved to the place config")
			if self.ui then
				self.ui:OpenFilterMigration(legacySnippet, {
					onOpenConfig = PlaceConfig.open,
					onDiscard = function() LegacyFilters.discard(self.settingsStore) end,
				})
			end
			return false
		end
		return true
	end

	local function sendDaemonConfig()
		sendMessage("pushConfig", { config = AzulService.toDaemonConfig(self.placeConfig) })
	end

	local function onInstanceRemoved(instance)
		if self.suppressOutbound then return end
		local guid = self.trackedInstances[instance]
		if not guid then return end

		self.trackedInstances[instance] = nil
		self.guidMap[guid] = nil
		self.usedGuids[guid] = nil

		queueDeletion(guid)
	end

	--- Connects the change listeners of an instance that already passed `shouldIncludeInSnapshot`
	local function attachListenersToIncluded(instance)
		if self.listenerAttachedInstances[instance] then return end
		self.listenerAttachedInstances[instance] = true

		local nameConnnection = instance:GetPropertyChangedSignal("Name"):Connect(function()
			if not shouldIncludeInSnapshot(instance) then return end
			sendInstanceUpdateDedup(instance)
		end)
		table.insert(self.connections, nameConnnection)

		local parentConnection = instance:GetPropertyChangedSignal("Parent"):Connect(function()
			if instance.Parent == nil then
				return
			elseif not shouldIncludeInSnapshot(instance) then
				onInstanceRemoved(instance)
				return
			end
			sendInstanceUpdateDedup(instance)
		end)
		table.insert(self.connections, parentConnection)

		if AzulService.isScript(instance) then
			local sourceConnection = (instance :: Script):GetPropertyChangedSignal("Source"):Connect(function()
				if not self.syncEnabled or not shouldIncludeInSnapshot(instance) then return end
				onScriptChanged(instance :: Script)
			end)
			table.insert(self.connections, sourceConnection)
		end

		if instance.ClassName == "Script" then
			local runContextConnection = (instance :: Script):GetPropertyChangedSignal("RunContext"):Connect(function()
				if not shouldIncludeInSnapshot(instance) then return end
				sendInstanceUpdateDedup(instance)
			end)
			table.insert(self.connections, runContextConnection)
		end
	end

	local function attachListeners(instance)
		if shouldIncludeInSnapshot(instance) then attachListenersToIncluded(instance) end
	end

	local function onInstanceAdded(instance: Instance)
		if self.suppressOutbound then return end
		if not shouldIncludeInSnapshot(instance) then return end

		local data = AzulService.instanceToData(instance, self.trackedInstances, self.guidMap, self.usedGuids)
		if not data then return end
		-- A reparent through nil fires Removing then Added in one batch; the re-add cancels the queued delete
		self.pendingDeletes[data.guid] = nil
		sendInstanceUpdateDedup(instance)
		attachListenersToIncluded(instance)
	end

	local function sendFullSnapshot(options: { includeProperties: boolean, scriptsAndDescendantsOnly: boolean }?)
		self:infoPrint("Sending full snapshot...")

		local includeProperties = options and options.includeProperties == true
		local scriptsAndDescendantsOnly = options and options.scriptsAndDescendantsOnly == true
		-- Pack snapshots end the session, so only a live sync needs listeners
		local isLiveSync = not includeProperties and not scriptsAndDescendantsOnly
		local includeAncestorsOfScripts: { [Instance]: boolean } = {}

		if scriptsAndDescendantsOnly then
			for _, descendant in ipairs(game:GetDescendants()) do
				if AzulService.isScript(descendant) and shouldIncludeInSnapshot(descendant) then
					local current: Instance? = descendant
					-- A marked ancestor means a previous script already walked the rest of this chain
					while current and current ~= game and not includeAncestorsOfScripts[current] do
						if shouldIncludeInSnapshot(current) then includeAncestorsOfScripts[current] = true end
						current = current.Parent
					end
				end
			end
		end

		self.trackedInstances = {}
		self.guidMap = {}
		self.usedGuids = {}

		local instances = {}
		local scriptCount = 0
		local batchSize = 400

		local queue = {}
		for _, service in ipairs(game:GetChildren()) do
			if shouldIncludeInSnapshot(service) then
				table.insert(queue, {
					instance = service,
					hasScriptAncestor = false,
				})
			end
		end

		local index = 1
		while index <= #queue do
			if not self.syncEnabled then
				self:infoPrint("Snapshot aborted - sync disabled")
				return
			end

			local queued = queue[index]
			local instance = queued.instance
			local hasScriptAncestor = queued.hasScriptAncestor == true

			local includeByMode = true
			if scriptsAndDescendantsOnly then
				includeByMode = AzulService.isScript(instance)
					or hasScriptAncestor
					or includeAncestorsOfScripts[instance] == true
			end

			-- Queued instances already passed shouldIncludeInSnapshot
			if includeByMode then
				local data = AzulService.instanceToData(instance, self.trackedInstances, self.guidMap, self.usedGuids, {
					includeProperties = includeProperties,
				})
				if data then
					table.insert(instances, data)

					self.trackedInstances[instance] = data.guid
					self.guidMap[data.guid] = instance
					-- Attached before the snapshot is sent, so edits right after the daemon syncs aren't missed
					if isLiveSync then attachListenersToIncluded(instance) end

					if AzulService.isScript(instance) then
						scriptCount += 1
					end
				end
			end

			for _, child in ipairs(instance:GetChildren()) do
				if shouldIncludeInSnapshot(child) then
					table.insert(queue, {
						instance = child,
						hasScriptAncestor = hasScriptAncestor or AzulService.isScript(instance),
					})
				end
			end

			if index % batchSize == 0 then task.wait() end
			index += 1
		end

		local sent = sendMessage("fullSnapshot", { data = instances, placeId = game.PlaceId })
		if not sent then
			-- Full snapshot encoding failed; find and exclude the problematic instance(s)
			self:infoPrint("Full snapshot encoding failed! Scanning for non-encodable instances...")
			local filteredInstances = {}
			for _, instanceData in ipairs(instances) do
				if pcall(HttpService.JSONEncode, HttpService, instanceData) then
					table.insert(filteredInstances, instanceData)
				else
					warn(
						`[Azul]: Instance "{instanceData.name}" ({instanceData.className}) at {table.concat(
							instanceData.path or {},
							"."
						)} cannot be JSON-encoded and will be excluded from this sync session. This is usually caused by null bytes or non-UTF-8 characters in the instance name or script source.`
					)
				end
			end
			instances = filteredInstances
			if #filteredInstances > 0 then
				sendMessage("fullSnapshot", { data = filteredInstances, placeId = game.PlaceId })
			else
				warn("[Azul]: No instances could be encoded, sync cannot proceed for this session.")
				return
			end
		end
		self:infoPrint("Snapshot sent:", #instances, "instances (", scriptCount, "scripts )")

		if self.syncEnabled then
			if includeProperties or scriptsAndDescendantsOnly then
				self:debugPrint(
					`Snapshot sent with options (includeProperties={tostring(includeProperties)}, scriptsAndDescendantsOnly={tostring(
						scriptsAndDescendantsOnly
					)}) - stopping sync since "pack" is one-shot.`
				)
				self:stopSync()
				return
			end

			self.batchingEnabled = true
			self.batchFlushToken += 1
			-- Sends the edits made while the snapshot was being built
			flushOutboundQueues()
		end
	end

	--[=[
		The handshake is considered complete once we receive any message from the daemon, even if it's not an explicit handshakeAck. 
		This is to handle the case where the daemon might send a message before it receives our handshakeStudio message, 
		which would indicate that the daemon is alive and has received our handshake attempt.
		]=]
	local function completeHandshake()
		self.handshakeComplete = true
		self.settingsStore:markPlaceSynced()
		self.settingsStore:setDaemonUrl(self.wsUrl)
		if self.ui then self.ui:UpdateHandshakeState(true) end
		if self._handshakeBindable then pcall(function() self._handshakeBindable:Fire() end) end
	end

	local function implicitHandshake()
		if self.handshakeComplete then return end
		self:debugPrint("Handshake implicitly satisfied by daemon message")
		completeHandshake()
	end

	-- Roblox can't change an instance's ClassName in place. Recreates
	-- `existing` as newClassName, migrating its children and reusing its
	-- tracking GUID, instead of a plain create (duplicate) or reparent
	-- (which would silently keep the old class).
	local function migrateInstanceChildren(
		existing: Instance,
		newClassName: string,
		name: string,
		parent: Instance
	): (Instance?, string?)
		local okNew, newInst = pcall(function() return Instance.new(newClassName) end)
		local instance: Instance = if okNew and newInst then newInst else Instance.new("Folder")
		instance.Name = name
		instance.Parent = parent

		local migratedChildren: { Instance } = {}
		local migrationFailed = false
		for _, child in existing:GetChildren() do
			local movedOk = pcall(function() child.Parent = instance end)
			if movedOk then
				table.insert(migratedChildren, child)
			else
				migrationFailed = true
				break
			end
		end

		if migrationFailed then
			-- Roll back already-migrated children so `existing` is left exactly
			-- as it was, then abort instead of destroying children that failed
			-- to move or reporting a false success.
			for _, child in migratedChildren do
				pcall(function() child.Parent = existing end)
			end
			pcall(function() instance:Destroy() end)
			return nil, `Failed to migrate children converting '{name}' to {newClassName}; aborting`
		end

		local oldGuid = self.trackedInstances[existing]
		self.trackedInstances[existing] = nil
		pcall(function() existing:Destroy() end)
		if oldGuid then
			self.trackedInstances[instance] = oldGuid
			self.guidMap[oldGuid] = instance
			self.usedGuids[oldGuid] = true
		end

		return instance, nil
	end

	local function trackAppliedInstances(appliedGuidMap: { [string]: Instance })
		for guid, instance in appliedGuidMap do
			self.guidMap[guid] = instance
			self.trackedInstances[instance] = guid
			attachListeners(instance)
		end
	end

	--- Applies a one-shot build or push from the daemon, then ends the session
	local function applyDaemonSnapshot(kind: string, progressText: string, apply: () -> ())
		implicitHandshake()
		self:infoPrint(`Applying {kind} snapshot from daemon`)
		self:notify(progressText)
		-- Suppressed before the yield so a disconnect during it waits for the apply instead of stopping the session
		setOutboundSuppressed(true)
		-- Yield a frame so the notification renders before the apply blocks the thread
		task.wait()

		local ok, err: string? = pcall(apply)

		setOutboundSuppressed(false)
		if not ok then
			warn(`[Azul]: Error applying {kind} snapshot:`, err)
			self:notify(`The {kind} didn't finish. Check the Output for details.`, 10)
		end

		local snapshotClient = self.wsClient
		task.delay(0.5, function()
			if self.wsClient == snapshotClient then self:stopSync() end
		end)
	end

	local function processMessage(message)
		self:debugPrint("Processing message type:", message.type)

		if message.type == "patchScript" then
			self:debugPrint("Patch requested for GUID:", message.guid)
			local instance = self.guidMap[message.guid]
			if instance and AzulService.isScript(instance) then
				discardPendingScriptChange(message.guid)
				self.patchedSources[message.guid] = message.source
				AzulService.setScriptSource(instance :: Script, message.source)
				self:infoPrint("Updated script:", `{instance.Parent}.{instance.Name}`)
			else
				warn("[Azul]: Cannot apply patch - instance not found for GUID:", message.guid)
				local count = 0
				for _ in pairs(self.guidMap) do
					count += 1
				end
				warn("[Azul]: Total tracked instances:", count)
			end
		elseif message.type == "createInstance" then
			self:debugPrint("Create instance requested from filesystem:", message.name, message.className)
			setOutboundSuppressed(true)

			local ok, err = pcall(function(): Instance?
				local parent = AzulService.getOrCreatePath(message.parentPath or {})
				local existing = parent:FindFirstChild(message.name)
				local instance: Instance

				if existing and existing.ClassName == message.className then
					instance = existing
				elseif existing and existing.ClassName == "Folder" and AzulService.isScriptClass(message.className) then
					-- Nested-scripts convention: a script file created alongside a same-named
					-- folder means that folder IS the script's children container. Migrate
					-- into the new class, reusing the folder's tracking GUID.
					local migrated, migrateErr =
						migrateInstanceChildren(existing, message.className, message.name, parent)
					if not migrated then
						warn(`[Azul]: {migrateErr}`)
						return nil
					end
					instance = migrated
				else
					local okNew, newInst = pcall(function() return Instance.new(message.className) end)
					if okNew and newInst then
						instance = newInst
					else
						instance = Instance.new("Folder")
					end
					instance.Name = message.name
					instance.Parent = parent
				end

				if AzulService.isScriptClass(message.className) and message.source ~= nil then
					if AzulService.isScript(instance) then
						AzulService.setScriptSource(instance :: Script, message.source)
					end
				end

				Serializer.applySerializedProperties(instance, message.properties)
				attachListeners(instance)
				return instance
			end)

			setOutboundSuppressed(false)

			if ok and err then
				local createdInst = err :: Instance
				sendInstanceUpdateDedup(createdInst)
				self:infoPrint(`Created instance from filesystem: {createdInst.Name} ({createdInst.ClassName})`)
			elseif not ok then
				warn("[Azul]: Failed to create instance from filesystem:", err)
			end
		elseif message.type == "deleteInstance" then
			self:debugPrint("Delete instance requested from filesystem")
			setOutboundSuppressed(true)

			local targetInst: Instance? = nil

			if type(message.guid) == "string" and message.guid ~= "" then targetInst = self.guidMap[message.guid] end

			-- Deletes by path only when the whole path resolves, so a stale path never destroys an ancestor
			if not targetInst and type(message.path) == "table" and #message.path > 0 then
				targetInst = InstancePathUtils.findInstanceByPath(message.path)
			end

			if targetInst and not AzulService.isProtectedRobloxContainer(targetInst) then
				local name = targetInst.Name

				-- Clear tracking state for the whole subtree before destroying it.
				-- Outbound suppression is active here, so onInstanceRemoved (which
				-- normally does this cleanup) won't run for any descendant, leaving
				-- ghost entries pointing at now-destroyed instances otherwise.
				local function clearTracking(inst: Instance)
					local instGuid = self.trackedInstances[inst]
					if instGuid then
						self.trackedInstances[inst] = nil
						self.guidMap[instGuid] = nil
						self.usedGuids[instGuid] = nil
					end
					self.listenerAttachedInstances[inst] = nil
				end
				clearTracking(targetInst)
				for _, descendant in ipairs(targetInst:GetDescendants()) do
					clearTracking(descendant)
				end

				pcall(function() targetInst:Destroy() end)
				self:infoPrint(`Deleted instance from filesystem: {name}`)
			elseif targetInst then -- The target instance is protected
				warn("[Azul]: Refused to delete protected container:", targetInst:GetFullName())
			else
				warn("[Azul]: Delete requested from filesystem but the target was not found")
			end

			setOutboundSuppressed(false)
		elseif message.type == "moveInstance" then
			self:debugPrint("Move instance requested from filesystem:", message.guid, message.name)
			setOutboundSuppressed(true)

			local ok, instanceResult = pcall(function(): Instance?
				local instance = self.guidMap[message.guid]
				if not instance then return nil end
				if AzulService.isProtectedRobloxContainer(instance) then return nil end

				local parent = AzulService.getOrCreatePath(message.parentPath or {})
				local targetName = if type(message.name) == "string" and message.name ~= ""
					then message.name
					else instance.Name

				if
					type(message.className) == "string"
					and message.className ~= ""
					and message.className ~= instance.ClassName
				then
					-- The filesystem rename implies a class change. Recreate as the new
					-- class (reusing the GUID) instead of a plain reparent, which can't
					-- change ClassName and would silently keep the old one.
					local migrated, migrateErr =
						migrateInstanceChildren(instance, message.className, targetName, parent)
					if not migrated then
						warn(`[Azul]: {migrateErr}`)
						return nil
					end
					instance = migrated
					if AzulService.isScript(instance) and message.source ~= nil then
						discardPendingScriptChange(message.guid)
						self.patchedSources[message.guid] = message.source
						AzulService.setScriptSource(instance :: Script, message.source)
					end
					Serializer.applySerializedProperties(instance, message.properties)
					attachListeners(instance)
					return instance
				end

				-- Reparent/rename the existing instance so its whole subtree
				-- (scripts AND non-script instances) moves with it, keeping GUIDs.
				instance.Parent = parent
				instance.Name = targetName
				-- The file was edited along with the rename; apply it before the move is echoed back
				if AzulService.isScript(instance) and message.source ~= nil then
					discardPendingScriptChange(message.guid)
					self.patchedSources[message.guid] = message.source
					AzulService.setScriptSource(instance :: Script, message.source)
				end
				Serializer.applySerializedProperties(instance, message.properties)
				return instance
			end)

			setOutboundSuppressed(false)

			if ok and instanceResult then
				local movedInst = instanceResult :: Instance
				sendInstanceUpdateDedup(movedInst)
				self:infoPrint(`Moved instance from filesystem: {movedInst.Name}`)
			elseif ok and not instanceResult then
				warn("[Azul]: Move requested from filesystem but no tracked instance matched GUID:", message.guid)
			elseif not ok then
				warn("[Azul]: Failed to move instance from filesystem:", instanceResult)
			end
		elseif message.type == "requestSnapshot" then
			-- The daemon requests a snapshot before its handshakeAck arrives, so the config is sent here to reach it first
			if not self.handshakeComplete then sendDaemonConfig() end
			implicitHandshake()
			if self.disconnectRequested then
				self:infoPrint("Packing place before disconnecting...")
				self:notify("Packing your Place before disconnecting...")
			else
				self:infoPrint("Snapshot requested by daemon")
			end
			sendFullSnapshot(message.options)
		elseif message.type == "buildSnapshot" then
			applyDaemonSnapshot("build", "Applying build...", function()
				if message.destructive == true then wipeBuildRoots(message.data or {}) end

				local created, updated, appliedGuidMap = AzulService.applySnapshotInstances(message.data)
				trackAppliedInstances(appliedGuidMap)
				self:infoPrint(`Build snapshot applied ({created} created, {updated} updated)`)
				self:notify(`Build finished ({created} created, {updated} updated)`)
			end)
		elseif message.type == "pushSnapshot" then
			applyDaemonSnapshot("push", "Pushing...", function()
				for _, mapping in ipairs(message.mappings or {}) do
					local destination = mapping.destination or {}
					if #destination == 0 then
						warn("[Azul]: Push mapping missing destination; skipping")
						continue
					end

					self:debugPrint(
						`Destination for push snapshot: {table.concat(destination, "/")}, destructive: {tostring(
							mapping.destructive
						)}`
					)

					-- The snapshot defines the destination itself when its source has an init script
					local instances: { AzulService.InstanceData } = mapping.instances or {}
					local destinationRoot: AzulService.InstanceData? = nil
					for _, item in instances do
						if
							#item.path == #destination
							and table.concat(item.path, "\0") == table.concat(destination, "\0")
						then
							destinationRoot = item
							break
						end
					end

					local targetContainer = if destinationRoot and #destination >= 2
						then AzulService.getOrCreateDestinationRoot(
							destination,
							destinationRoot.className,
							mapping.destructive == true
						)
						else AzulService.getOrCreatePath(destination)
					if mapping.destructive then AzulService.wipeChildren(targetContainer, self.syncRules) end

					local created, updated, appliedGuidMap =
						AzulService.applySnapshotInstances(instances, mapping.destination)
					trackAppliedInstances(appliedGuidMap)
					self:infoPrint(
						`Push applied to {table.concat(destination, ".")} ({created} created, {updated} updated)`
					)
					self:notify(`Pushed to {table.concat(destination, ".")} ({created} created, {updated} updated)`)
				end
			end)
		elseif message.type == "requestPushConfig" then
			sendDaemonConfig()
		elseif message.type == "handshakeAck" then
			local daemonVersion = message.version
			if
				type(daemonVersion) ~= "string"
				or getMajorMinorVersion(daemonVersion) ~= getMajorMinorVersion(AzulService.VERSION)
			then
				warn(`---------------------`)
				warn(`[Azul]: VERSION MISMATCH: Daemon v{daemonVersion or "unknown"}, Plugin v{AzulService.VERSION}.`)
				warn(`[Azul]: Make sure both are updated and using matching versions!`)
				warn(`---------------------`)
				self:notify(
					`To connect, update Azul and this plugin to the same version. You have Azul v{daemonVersion or "unknown"} and plugin v{AzulService.VERSION}.`,
					15
				)
				self:stopSync()
				return
			end

			if not self.handshakeComplete then
				self:debugPrint("Handshake acknowledged by daemon")
				self:infoPrint(`Connected to Azul at {self.wsUrl}`)
				self:notify(`Connected to Azul at {self.wsUrl}`)
				sendDaemonConfig()
				completeHandshake()
			end
		elseif message.type == "daemonDisconnect" then
			if not self.disconnectRequested then self:infoPrint("Daemon is shutting down; disconnecting plugin") end
			self:stopSync(true)
		elseif message.type == "daemonBusy" or message.type == "connectionRejected" then
			local text = message.message
				or `Another Studio window is connected to {self.wsUrl}. Disconnect it first, or use a different port.`
			warn("[Azul]:", text)
			self:notify(text, 15)
			-- Retrying would just be rejected again
			self:stopAutoConnect()
			self:stopSync(true)
		elseif message.type == "error" then
			warn("[Azul]: Daemon error:\n", message.message)
			self:notify(`Azul had an error: {message.message}`, 10)
		elseif message.type == "pong" then
			self:debugPrint("Received pong")
		else
			warn("[Azul]: Unknown message type:", message.type)
		end
	end

	local function tryHandshake(): boolean
		if not self.wsClient then
			warn("[Azul]: Cannot perform handshake - WebSocket client not initialized")
			return false
		end

		if not self.wsClient.connected then
			warn("[Azul]: Cannot perform handshake - WebSocket client not connected")
			return false
		end

		local tries = 0
		local HANDSHAKE_MAX_RETRIES = safeGetNumber(self.config.MAX_HANDSHAKES, 5)
		local HANDSHAKE_TIMEOUT = 2
		self.handshakeComplete = false

		repeat
			self:debugPrint(`Attempting handshake with daemon... (try {tries}/{HANDSHAKE_MAX_RETRIES})`)
			sendMessage("handshakeStudio", { version = AzulService.VERSION })

			local startTime = tick()
			while tick() - startTime < HANDSHAKE_TIMEOUT do
				if not self.syncEnabled or not self.wsClient or not self.wsClient.connected then return false end
				if self.handshakeComplete then return true end
				task.wait(0.1)
			end

			tries += 1

			--// Otherwise would bloat the console
			if not self.config.AUTO_CONNECT then warn(`[Azul]: Handshake attempt {tries} failed, retrying...`) end

		--self.wsClient:reconnect()
		until tries >= HANDSHAKE_MAX_RETRIES

		return self.handshakeComplete
	end

	function self:reloadSourcemap() sendFullSnapshot() end

	--- Port set by the place config when it was last read
	local placePort: number? = nil

	--- Returns the address to connect to, and whether it's the user's own instead of the one from the place config
	local function resolveAddress(): (string, boolean)
		local placeAddress = self.settingsStore:getPlaceAddress()
		local address = if placeAddress then placeAddress.address else self.config.DEFAULT_ADDRESS
		if not placePort then return address, false end
		if placeAddress and placeAddress.overridesPlaceConfig then return address, true end
		return WebSocketClient.withPort(address, placePort), false
	end

	local function showAddress()
		local address, isOverridden = resolveAddress()
		if self.ui then self.ui:UpdateAddress(address, placePort, isOverridden) end
	end

	--- Shows the address the next connection will use, after reading the place config again
	function self:refreshAddress()
		-- Loading adds a copy of the config to the Place, which live sync would send to the Daemon
		if self.handshakeComplete then return end

		local placeConfig = PlaceConfig.load()
		if placeConfig then placePort = placeConfig.port end
		showAddress()
	end

	--- Saves the user's own address for this Place. An empty one goes back to the default, and a lone port keeps the host.
	function self:setAddress(address: string)
		address = address:match("^%s*(.-)%s*$") :: string
		if address:match("^%d+$") then
			address = WebSocketClient.withPort(resolveAddress(), tonumber(address) :: number)
		end

		self.settingsStore:setPlaceAddress(if address == ""
			then nil
			else {
				address = address,
				overridesPlaceConfig = placePort ~= nil,
			})
		showAddress()
	end

	--- Chooses between the user's own address and the one from the place config
	function self:setPlaceConfigOverridden(isOverridden: boolean)
		local placeAddress = self.settingsStore:getPlaceAddress()
		self.settingsStore:setPlaceAddress({
			address = if placeAddress then placeAddress.address else (resolveAddress()),
			overridesPlaceConfig = isOverridden,
		})
		showAddress()
	end

	--- Returns false if an error in the place config blocks connecting, which retrying doesn't fix
	function self:startSync(suppressInfo: boolean?): boolean
		if self.syncEnabled then
			warn(`[Azul::{script}]: A Sync Session already active!`)
			return true
		end
		local suppress = suppressInfo == true
		self._suppressAutoConnectLogs = suppress
		if not suppress then self:infoPrint("Starting sync...") end

		if not loadPlaceConfig() then return false end
		self:refreshAddress()
		self.wsUrl = resolveAddress()

		self.syncEnabled = true
		self.batchingEnabled = false
		self.batchFlushToken += 1

		if self.ui then self.ui:UpdateSyncState(true) end
		if self.ui then self.ui:UpdateHandshakeState(false) end

		self.wsClient = WebSocketClient.new(self.wsUrl, {
			debugMode = self.config.DEBUG_MODE,
			silentMode = self.config.SILENT_MODE,
		})

		if not self.wsClient then
			warn("[Azul]: Failed to create WebSocket client")
			self:stopSync()
			return true
		end

		self.wsClient:on("connect", function()
			self:debugPrint(`Connected to WebSocket at: {self.wsUrl}`)

			if not checkLegacyFilters() then
				self:stopAutoConnect()
				self:stopSync(true) -- The Daemon exits on a disconnect request, but the user still needs it to connect again
				return
			end

			local handshakeResult = tryHandshake()

			if not handshakeResult then
				-- warn("[Azul]: Failed to connect to the Daemon after multiple attempts, disconnecting...")
				-- A session that already stopped (e.g. daemonBusy) reported its own reason
				if self.syncEnabled and not self._suppressAutoConnectLogs then
					self:notify(
						`Azul didn't respond at {self.wsUrl}. Restart it in your terminal, then connect again.`,
						10
					)
				end
				self:stopSync()
				return
			end

			local descendantAddedConnection = game.DescendantAdded:Connect(function(instance)
				if self.syncEnabled then onInstanceAdded(instance) end
			end)
			table.insert(self.connections, descendantAddedConnection)

			local descendantRemovingConnection = game.DescendantRemoving:Connect(function(instance)
				if self.syncEnabled then onInstanceRemoved(instance) end
			end)
			table.insert(self.connections, descendantRemovingConnection)

			-- Roblox doesn't have a script-specific event for source changes, so we use the global signal.
			local textDocumentChangedConnection = ScriptEditorService.TextDocumentDidChange:Connect(
				function(scriptDocument, _)
					if not self.syncEnabled then return end

					local changedScript = scriptDocument:GetScript()
					if not changedScript then return end
					if not self.trackedInstances[changedScript] then return end

					onScriptChanged(changedScript :: Script)
				end
			)
			table.insert(self.connections, textDocumentChangedConnection)
		end)

		self.wsClient:on("message", function(message) processMessage(message) end)

		self.wsClient:on("disconnect", function()
			if not self.syncEnabled then return end
			-- The daemon closes right after sending a push/build; let the snapshot finish applying first
			while self.suppressOutbound do
				task.wait()
			end
			if not self._suppressAutoConnectLogs then self:infoPrint("Disconnected from daemon") end
			self:stopSync()
		end)

		self.wsClient:on("error", function(error) warn("[Azul]: Connection error:", error) end)

		local wsClient = self.wsClient
		local connected = wsClient:connect()
		if self.wsClient ~= wsClient then
			-- The session was stopped while connecting
			table.clear(wsClient.messageHandlers)
			wsClient:disconnect()
			return true
		end
		if not connected then
			if not self._suppressAutoConnectLogs then
				warn("[Azul]: Failed to connect to daemon")
				self:notify(
					`Couldn't find Azul at {self.wsUrl}. Run azul in your project's folder, then connect again. If it's already running, check its version and port.`,
					10
				)
			end
			self:stopSync()
			return true
		end

		local heartbeatConnection = RunService.Heartbeat:Connect(function()
			if not self.syncEnabled then return end

			local now = os.time()
			if now - self.lastHeartbeat > safeGetNumber(self.config.HEARTBEAT_INTERVAL, 30) then
				if not sendMessage("ping", {}) then
					warn("[Azul]: Lost connection to daemon")
					self:stopSync()
					return
				end
				self.lastHeartbeat = now
			end
		end)
		table.insert(self.connections, heartbeatConnection)

		if not self._suppressAutoConnectLogs then self:infoPrint("Sync enabled") end
		return true
	end

	--[=[
		Asks the Daemon to disconnect, keeping the connection open so it can pack the place first if the place's config enables `packOnExit`.
		The Daemon replies with `daemonDisconnect` once done. Calling this again while waiting disconnects right away.
	]=]
	function self:requestDisconnect()
		if not self.syncEnabled then return end
		if self.disconnectRequested or not self.handshakeComplete then
			self:stopSync()
			return
		end

		self.disconnectRequested = true
		self:infoPrint("Disconnecting...")
		sendMessage("clientDisconnect", {})

		local client = self.wsClient
		task.delay(DISCONNECT_TIMEOUT, function()
			if self.wsClient ~= client or not self.disconnectRequested then return end
			warn("[Azul]: Daemon didn't respond to the disconnect request; disconnecting anyway")
			self:stopSync(true)
		end)
	end

	function self:stopSync(dontRelayDisconnect: boolean?)
		if not self.syncEnabled then return end
		self.disconnectRequested = false

		if not dontRelayDisconnect then sendMessage("clientDisconnect", {}) end

		local suppress = self._suppressAutoConnectLogs == true
		if not suppress then self:infoPrint("Stopping sync...") end
		if self.handshakeComplete then self:notify("Disconnected from Azul") end
		self.syncEnabled = false
		self.handshakeComplete = false

		if self.ui then self.ui:UpdateHandshakeState(false) end
		if self.ui then self.ui:UpdateSyncState(false) end

		if self.wsClient then self.wsClient:disconnect() end
		self.wsClient = nil

		self.trackedInstances = {}
		self.guidMap = {}
		table.clear(self.listenerAttachedInstances)
		table.clear(self.pendingInstanceUpdates)
		table.clear(self.pendingScriptChanges)
		table.clear(self.pendingDeletes)
		table.clear(self.patchedSources)

		self.batchingEnabled = false
		self.batchFlushToken += 1

		for _, conn in ipairs(self.connections) do
			conn:Disconnect()
		end
		self.connections = {}

		-- Preserve current suppress state for deciding whether to print "Sync stopped"
		local wasSuppressed = self._suppressAutoConnectLogs == true
		self._suppressAutoConnectLogs = false
		if not wasSuppressed then self:infoPrint("Sync stopped") end
	end

	function self:onSettingsScopeChanged(newScope: string)
		if newScope == self.settingsStore:getScope() then return end

		self.settingsStore:setScope(newScope)
		if self.ui then
			self.ui:SetSettingsScope(self.settingsStore:getScope())
			self.ui:UpdateConfig()
		end
		showAddress()

		local scopeLabel = if self.settingsStore:getScope() == Enums.scope.GLOBAL then "every Place" else "this Place"
		self:infoPrint(`Settings are now saved for {scopeLabel}`)
	end

	-- Auto-connect control: run a background task to attempt connects and honor config
	function self:startAutoConnect()
		if self._autoConnectThread then return end
		-- Deferred so that the thread is stored before the loop can end
		self._autoConnectThread = task.defer(function()
			local attempts = 0
			self:infoPrint("Auto-connect enabled")
			self:debugPrint("AutoConnect: watchdog started")

			while self.config.AUTO_CONNECT do
				-- If not syncing, attempt to start
				if not self.syncEnabled and not self.handshakeComplete then
					self:debugPrint("AutoConnect: starting sync...")
					if not self:startSync(true) then break end
				end

				-- Wait for handshake or failure
				local handshakeFired = false
				local conn
				if self._handshakeBindable then
					conn = self._handshakeBindable.Event:Connect(function() handshakeFired = true end)
				end

				local waitCount = 0
				while
					self.syncEnabled
					and not self.handshakeComplete
					and waitCount < safeGetNumber(self.config.MAX_HANDSHAKES, 5)
				do
					task.wait(1)
					waitCount += 1
					if handshakeFired then break end
				end

				if conn then conn:Disconnect() end

				if self.handshakeComplete then
					attempts = 0
					self:debugPrint("AutoConnect: connection succeeded")
					-- Idle while connected
					repeat
						task.wait(2)
					until not self.handshakeComplete or not self.config.AUTO_CONNECT
				else
					attempts += 1
					self:debugPrint(`AutoConnect: attempt {attempts} failed`)
					if self.config.MAX_RECONNECTIONS ~= -1 and attempts >= self.config.MAX_RECONNECTIONS then
						self:infoPrint(
							`Auto-connect: Reached max attempts ({self.config.MAX_RECONNECTIONS}). Stopping.`
						)
						self:notify(
							"Auto Connect stopped because it couldn't find Azul. Click Connect to try again.",
							10
						)
						break
					end
					-- Wait before next attempt
					task.wait(safeGetNumber(self.config.RECONNECTION_INTERVAL, 5))
				end
				if not self.config.AUTO_CONNECT then break end
				-- minor yield to avoid tight loop
				task.wait(0.1)
			end

			self._autoConnectThread = nil
			self:debugPrint("AutoConnect: watchdog stopped")
		end)
	end

	function self:stopAutoConnect()
		if not self._autoConnectThread then return end
		local ok, err = pcall(function() task.cancel(self._autoConnectThread) end)
		self._autoConnectThread = nil
		if not ok then warn("AutoConnect: failed to cancel thread:", err) end
	end

	return self :: SyncSession
end

return SyncSession
