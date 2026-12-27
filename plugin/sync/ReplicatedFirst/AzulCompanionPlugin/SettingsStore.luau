--!strict
--[[
	Settings storage helper for Azul plugin config.
	Handles global/project scope selection and persisted config values.
]]

local SettingsStore = {}
SettingsStore.__index = SettingsStore

type ScopeEnum = {
	GLOBAL: string,
	PROJECT: string,
}

type SettingsStoreOptions = {
	settingsKey: string?,
	settingsScopeKey: string?,
	defaultScope: string?,
}

export type SettingsStore = {
	plugin: Plugin,
	config: { [string]: any }, -- Reference to the live config table (Module) used by the plugin.
	scopeEnum: ScopeEnum,
	settingsKey: string,
	settingsScopeKey: string,
	scope: string,
	storedSettings: { [string]: any },

	getScopeKey: (self: SettingsStore, scope: string) -> string,
	getPlaceScopeSelectionKey: (self: SettingsStore) -> string,
	saveSelectedScope: (self: SettingsStore) -> (),
	loadSelectedScope: (self: SettingsStore) -> (),
	saveSettings: (self: SettingsStore) -> (),
	getStoredValue: (self: SettingsStore, key: string) -> any,
	removeStoredValues: (self: SettingsStore, keys: { string }) -> (),
	loadSettings: (self: SettingsStore) -> (),
	getScope: (self: SettingsStore) -> string,
	setScope: (self: SettingsStore, newScope: string) -> (),
	getLastSynced: (self: SettingsStore) -> number?,
	markPlaceSynced: (self: SettingsStore) -> (),
	forgetPlace: (self: SettingsStore) -> (),
	getDaemonUrl: (self: SettingsStore) -> string?,
	setDaemonUrl: (self: SettingsStore, url: string) -> (),
}

-- Plugin setting holding `{ [placeId]: os.time() of the last successful sync }`
local SYNCED_PLACES_KEY = "AZUL_SYNCED_PLACES"
-- Plugin setting holding `{ [placeId]: URL of the Daemon it last connected to }`
local DAEMON_URLS_KEY = "AZUL_DAEMON_URLS"

--[=[
	Constructor for SettingsStore.

	@param plugin The plugin instance, used for GetSetting/SetSetting.
	@param config Reference to the live config table (Module) used by the plugin. This table will be read from and written to.
	@param scopeEnum An enum table containing scope identifiers, e.g. `{ GLOBAL = "global", PROJECT = "project" }`.
	@param options Optional settings:<br/>- `settingsKey`: The key under which all settings will be stored in plugin settings. Default is "AZUL_SETTINGS".<br/>- `settingsScopeKey`: The key under which scope selections will be stored in plugin settings. Default is "AZUL_SETTINGS_SCOPE_BY_PLACE".<br/>- `defaultScope`: The default scope to use if no selection is found. Should be one of the values in scopeEnum. Default is scopeEnum.GLOBAL.

	@return A new instance of SettingsStore.
]=]
function SettingsStore.new(
	plugin: Plugin,
	config: { [string]: any },
	scopeEnum: ScopeEnum,
	options: SettingsStoreOptions?
): SettingsStore
	local self = setmetatable({}, SettingsStore)
	self.plugin = plugin
	self.config = config
	self.scopeEnum = scopeEnum
	self.settingsKey = if options and options.settingsKey then options.settingsKey else "AZUL_SETTINGS"
	self.settingsScopeKey = if options and options.settingsScopeKey
		then options.settingsScopeKey
		else "AZUL_SETTINGS_SCOPE_BY_PLACE"
	self.scope = if options and options.defaultScope then options.defaultScope else scopeEnum.GLOBAL
	self.storedSettings = {}

	self:loadSelectedScope()
	self:loadSettings()

	return (self :: any) :: SettingsStore
end

function SettingsStore:getScopeKey(scope: string): string
	local placeId = tostring(game.PlaceId or "0")
	if scope == self.scopeEnum.PROJECT then return `project_{placeId}` end
	return self.scopeEnum.GLOBAL
end

function SettingsStore:getPlaceScopeSelectionKey(): string return tostring(game.PlaceId or "0") end

function SettingsStore:saveSelectedScope()
	local selectedScopes = self.plugin:GetSetting(self.settingsScopeKey)
	if type(selectedScopes) ~= "table" then selectedScopes = {} end

	selectedScopes[self:getPlaceScopeSelectionKey()] = self.scope
	self.plugin:SetSetting(self.settingsScopeKey, selectedScopes)
end

function SettingsStore:loadSelectedScope()
	local selectedScopes = self.plugin:GetSetting(self.settingsScopeKey)
	if type(selectedScopes) ~= "table" then return end

	local selectedScope = selectedScopes[self:getPlaceScopeSelectionKey()]
	if selectedScope == self.scopeEnum.GLOBAL or selectedScope == self.scopeEnum.PROJECT then
		self.scope = selectedScope
	end
end

function SettingsStore:saveSettings()
	local allSettings = self.plugin:GetSetting(self.settingsKey)
	if type(allSettings) ~= "table" then allSettings = {} end

	local scopeKey = self:getScopeKey(self.scope)
	local scopedSettings = if type(allSettings[scopeKey]) == "table" then allSettings[scopeKey] else {}
	for key, value in pairs(self.config) do
		scopedSettings[key] = value
	end

	-- Always persist debug/silent at the global level.
	local globalScoped = allSettings[self.scopeEnum.GLOBAL]
	if type(globalScoped) ~= "table" then globalScoped = {} end
	globalScoped.DEBUG_MODE = self.config.DEBUG_MODE
	globalScoped.SILENT_MODE = self.config.SILENT_MODE
	globalScoped.AUTO_OPEN_MODAL = self.config.AUTO_OPEN_MODAL
	globalScoped.SYNC_REMINDERS = self.config.SYNC_REMINDERS
	allSettings[self.scopeEnum.GLOBAL] = globalScoped

	allSettings[scopeKey] = scopedSettings
	self.storedSettings = allSettings
	self.plugin:SetSetting(self.settingsKey, allSettings)
end

function SettingsStore:loadSettings()
	local allSettings = self.plugin:GetSetting(self.settingsKey)
	if type(allSettings) ~= "table" then
		allSettings = {}

		-- Legacy flat settings fallback.
		for key, _ in pairs(self.config) do
			local legacyValue = self.plugin:GetSetting(key)
			if legacyValue ~= nil then self.config[key] = legacyValue end
		end

		self.storedSettings = allSettings
		return
	end

	self.storedSettings = allSettings

	local scopeKey = self:getScopeKey(self.scope)
	local scoped = allSettings[scopeKey]
	local globalScoped = allSettings[self.scopeEnum.GLOBAL]

	if type(scoped) ~= "table" then scoped = {} end
	if type(globalScoped) ~= "table" then globalScoped = {} end

	for key, _ in pairs(self.config) do
		local value = scoped[key]
		if value == nil and scopeKey ~= self.scopeEnum.GLOBAL then value = globalScoped[key] end
		if value ~= nil then self.config[key] = value end
	end

	-- DEBUG_MODE, SILENT_MODE, AUTO_OPEN_MODAL and SYNC_REMINDERS always come from global.
	if globalScoped.DEBUG_MODE ~= nil then self.config.DEBUG_MODE = globalScoped.DEBUG_MODE end
	if globalScoped.SILENT_MODE ~= nil then self.config.SILENT_MODE = globalScoped.SILENT_MODE end
	if globalScoped.AUTO_OPEN_MODAL ~= nil then self.config.AUTO_OPEN_MODAL = globalScoped.AUTO_OPEN_MODAL end
	if globalScoped.SYNC_REMINDERS ~= nil then self.config.SYNC_REMINDERS = globalScoped.SYNC_REMINDERS end
end

--- Returns a stored value for the current scope, falling back to the global one. Also works for keys missing from `config`.
function SettingsStore:getStoredValue(key: string): any
	for _, scopeKey in { self:getScopeKey(self.scope), self.scopeEnum.GLOBAL } do
		local scoped = self.storedSettings[scopeKey]
		if type(scoped) == "table" and scoped[key] ~= nil then return scoped[key] end
	end
	return nil
end

--- Removes stored values from every scope
function SettingsStore:removeStoredValues(keys: { string })
	local allSettings = self.plugin:GetSetting(self.settingsKey)
	if type(allSettings) ~= "table" then return end

	for _, scoped in allSettings do
		for _, key in keys do
			scoped[key] = nil
		end
	end
	self.storedSettings = allSettings
	self.plugin:SetSetting(self.settingsKey, allSettings)
end

function SettingsStore:getScope(): string return self.scope end

function SettingsStore:setScope(newScope: string)
	if newScope ~= self.scopeEnum.GLOBAL and newScope ~= self.scopeEnum.PROJECT then return end
	if newScope == self.scope then return end

	self:saveSettings()
	self.scope = newScope
	self:saveSelectedScope()
	self:loadSettings()
end

--- Returns the synced-places table from plugin settings.
local function getSyncedPlaces(plugin: Plugin): { [string]: number }
	local places = plugin:GetSetting(SYNCED_PLACES_KEY)
	return if type(places) == "table" then places else {}
end

--[=[
	Returns when this Place was last synced (`os.time()`), or nil if it never was.
	Unpublished places (PlaceId 0) can't be told apart, so they are never tracked.
]=]
function SettingsStore:getLastSynced(): number?
	if game.PlaceId == 0 then return nil end
	return getSyncedPlaces(self.plugin)[tostring(game.PlaceId)]
end

--- Records that this Place was just synced.
function SettingsStore:markPlaceSynced()
	if game.PlaceId == 0 then return end
	local places = getSyncedPlaces(self.plugin)
	places[tostring(game.PlaceId)] = os.time()
	self.plugin:SetSetting(SYNCED_PLACES_KEY, places)
end

--- Returns the URL of the Daemon that this Place last connected to, or nil if it never did.
function SettingsStore:getDaemonUrl(): string?
	local urls = self.plugin:GetSetting(DAEMON_URLS_KEY)
	return if type(urls) == "table" then urls[tostring(game.PlaceId)] else nil
end

--- Stores the URL of the Daemon for playtests, whose clients can't read the place config.
function SettingsStore:setDaemonUrl(url: string)
	local urls = self.plugin:GetSetting(DAEMON_URLS_KEY)
	if type(urls) ~= "table" then urls = {} end
	urls[tostring(game.PlaceId)] = url
	self.plugin:SetSetting(DAEMON_URLS_KEY, urls)
end

--- Removes this Place from the synced places, so it no longer gets sync reminders.
function SettingsStore:forgetPlace()
	local places = getSyncedPlaces(self.plugin)
	places[tostring(game.PlaceId)] = nil
	self.plugin:SetSetting(SYNCED_PLACES_KEY, places)
end

return SettingsStore
