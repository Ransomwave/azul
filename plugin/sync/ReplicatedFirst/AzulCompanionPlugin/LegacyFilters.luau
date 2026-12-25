--!strict
--[=[
	Filters that older plugin versions stored in each user's plugin settings, before sync rules moved to the place config.
	Used to help users move their customised filters over.
]=]
local LegacyFilters = {}

local PlaceConfig = require("./PlaceConfig")
local SettingsStore = require("./SettingsStore")

local LEGACY_KEYS = { "LIST_TYPE", "SERVICE_LIST", "EXCLUDED_PARENTS", "IGNORED_CLASSES" }
local FIRST_DEFAULT_EXCLUDED_PARENTS = { "ServerStorage.RecPlugins" }
--- Services that a blacklist synced too, although they aren't in the defaults
local NON_DEFAULT_SERVICES =
	{ "Teams", "MaterialService", "TextChatService", "Chat", "LocalizationService", "TestService" }

local function haveSameItems(first: { string }, second: { string }): boolean
	if #first ~= #second then return false end
	for _, item in first do
		if not table.find(second, item) then return false end
	end
	return true
end

local function formatList(items: { string }): string
	local quoted = {}
	for _, item in items do
		table.insert(quoted, string.format("%q", item))
	end
	return `\{ {table.concat(quoted, ", ")} \}`
end

--- Returns the stored filters as a `sync` section to paste into the place config, or nil if they were never customised
function LegacyFilters.getSyncSnippet(settingsStore: SettingsStore.SettingsStore): string?
	local defaults = PlaceConfig.DEFAULT_SYNC
	local services = settingsStore:getStoredValue("SERVICE_LIST") or defaults.services
	local excludedPaths = settingsStore:getStoredValue("EXCLUDED_PARENTS") or defaults.excludedPaths
	local excludedClasses = settingsStore:getStoredValue("IGNORED_CLASSES") or defaults.excludedClasses

	local lines = {}
	if settingsStore:getStoredValue("LIST_TYPE") == "BLACKLIST" then
		local allowedServices = {}
		for _, service in defaults.services do
			if not table.find(services, service) then table.insert(allowedServices, service) end
		end
		for _, service in NON_DEFAULT_SERVICES do
			local instance = game:FindService(service)
			local isUsed = instance and #instance:GetChildren() > 0
			if isUsed and not table.find(services, service) then table.insert(allowedServices, service) end
		end
		table.insert(lines, `	-- Your blacklist was: {table.concat(services, ", ")}`)
		table.insert(lines, "	-- Only the services listed here are synced, so add any others that you need")
		table.insert(lines, `	services = {formatList(allowedServices)},`)
	elseif not haveSameItems(services, defaults.services) then
		table.insert(lines, `	services = {formatList(services)},`)
	end

	if
		not haveSameItems(excludedPaths, defaults.excludedPaths)
		and not haveSameItems(excludedPaths, FIRST_DEFAULT_EXCLUDED_PARENTS)
	then
		table.insert(lines, `	excludedPaths = {formatList(excludedPaths)},`)
	end

	if not haveSameItems(excludedClasses, defaults.excludedClasses) then
		table.insert(lines, `	excludedClasses = {formatList(excludedClasses)},`)
	end

	if #lines == 0 then return nil end
	return `sync = \{\n{table.concat(lines, "\n")}\n\},`
end

--- Deletes the stored filters, for every place
function LegacyFilters.discard(settingsStore: SettingsStore.SettingsStore) settingsStore:removeStoredValues(LEGACY_KEYS) end

return LegacyFilters
