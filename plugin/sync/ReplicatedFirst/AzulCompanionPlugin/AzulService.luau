--!strict
local AzulService = {}
AzulService.VERSION = "2.6.0"

-- Services
local ScriptEditorService = game:GetService("ScriptEditorService")
local HttpService = game:GetService("HttpService")
local InsertService = game:GetService("InsertService")

-- Modules
local Serializer = require("./Serializer")
local Config = require("./Config")
local Enums = require("./Enums")
local PlaceConfig = require("./PlaceConfig")

-- Logging helpers
local function debugPrint(...)
	if Config.SILENT_MODE or not Config.DEBUG_MODE then return end
	print(`[🐛 AzulService]:`, ...)
end

--[=[
	Utility: Check if instance is a script
	@param instance Instance - The instance to check
	@return boolean - True if the instance is a Script, LocalScript, or ModuleScript
]=]
function AzulService.isScript(instance)
	return instance:IsA("Script") or instance:IsA("LocalScript") or instance:IsA("ModuleScript")
end

function AzulService.isScriptClass(className)
	return className == "Script" or className == "LocalScript" or className == "ModuleScript"
end

--[=[
	Returns "Plugin" for a Script whose RunContext is Plugin, which the daemon syncs as a `.plugin.luau` file
	@param instance Instance - The instance to check
	@return string? - "Plugin", or nil for any other instance or RunContext
]=]
function AzulService.getSyncedRunContext(instance: Instance): string?
	if instance.ClassName == "Script" and (instance :: Script).RunContext == Enum.RunContext.Plugin then
		return "Plugin"
	end
	return nil
end

--[=[
	Utility: Rebuild service set from config
	@param serviceSet { [string]: boolean } - The service set to rebuild
]=]
function AzulService.rebuildServiceSet(serviceSet)
	table.clear(serviceSet)
	for _, name in Config.SERVICE_LIST do
		serviceSet[name] = true
	end
end

--- Utility: Check if instance should be excluded from sync
function AzulService.isExcluded(instance: Instance, serviceSet: { [string]: boolean })
	if not instance then return true end

	local fullName = instance:GetFullName()
	for _, excludedPath in Config.EXCLUDED_PARENTS do
		local isUnderExcludedPath = fullName:sub(1, #excludedPath + 1) == `{excludedPath}.`
		if fullName == excludedPath or isUnderExcludedPath then return true end
	end

	-- Walk up to the service
	local current: Instance? = instance
	while current do
		-- Is it an ignored ClassName?
		for _, className in Config.IGNORED_CLASSES do
			if current.ClassName == className then return true end
		end

		if current.Parent == game then
			-- Players' descendants are runtime Player objects that can't be rebuilt (WritePlayer), so only the service itself is kept
			if current ~= instance and current.ClassName == "Players" then return true end

			-- Handle whitelist/blacklist logic based on the service set
			local inList = serviceSet[current.Name] ~= nil

			if Config.LIST_TYPE == Enums.listType.WHITELIST then
				-- Whitelist: only allow services in the list
				-- debugPrint(`Included {instance} in whitelist`)
				return not inList
			else
				-- Blacklist: exclude services in the list
				-- debugPrint(`Excluded {instance} in blacklist`)
				return inList
			end
		end
		current = current.Parent
	end

	-- Not under DataModel
	return true
end

--- Utility: Get or create instance by path segments
function AzulService.getOrCreatePath(pathSegments: { string }): Instance
	local current: Instance = game
	for index, segment in pathSegments do
		local nextNode: Instance? = current:FindFirstChild(segment)

		if not nextNode then
			if index == 1 then
				local ok, service = pcall(function() return game:GetService(segment) end)
				if ok and service then nextNode = service end
			end

			if not nextNode then
				local newFolder = Instance.new("Folder")
				newFolder.Name = segment
				newFolder.Parent = current
				nextNode = newFolder
			end
		end

		current = nextNode :: Instance
	end

	return current
end

--[=[
	Gets the instance at a push destination whose root the snapshot defines, as `className`. A same-named instance of
	another class is replaced and its children move to the replacement. When `destructive`, other same-named siblings
	are destroyed so the destination resolves to one instance.
]=]
function AzulService.getOrCreateDestinationRoot(
	destination: { string },
	className: string,
	destructive: boolean
): Instance
	local parentPath = table.clone(destination)
	local rootName = table.remove(parentPath) :: string
	local parent = AzulService.getOrCreatePath(parentPath)

	local root: Instance? = nil
	local otherSiblings: { Instance } = {}
	for _, child in parent:GetChildren() do
		if child.Name ~= rootName then continue end
		if not root and child.ClassName == className then
			root = child
		elseif not AzulService.isProtectedRobloxContainer(child) then
			table.insert(otherSiblings, child)
		end
	end

	if not root then
		local ok, replacement = pcall(Instance.new, className)
		if not ok then return AzulService.getOrCreatePath(destination) end

		replacement.Name = rootName
		local replaced = table.remove(otherSiblings, 1)
		if replaced then
			for _, child in replaced:GetChildren() do
				child.Parent = replacement
			end
			replaced:Destroy()
		end
		replacement.Parent = parent
		root = replacement
	end

	if destructive then
		for _, sibling in otherSiblings do
			local ok, err = pcall(function() sibling:Destroy() end)
			if not ok then warn(`[Azul]: Cannot destroy '{sibling.Name}': {err}`) end
		end
	end

	return root :: Instance
end

function AzulService.isProtectedRobloxContainer(instance: Instance?): boolean
	if not instance then return false end

	-- Can't destroy terrain!
	-- In the future, we may want to serialize terrain chunks and wipe them here
	-- For now, just skip terrain entirely
	if instance:IsA("Terrain") then return true end

	-- Top-level services cannot be destroyed or reparented
	-- GetService creates a missing service, so it only runs for children of the DataModel
	if instance.Parent == game and pcall(function() return game:GetService(instance.Name) end) then return true end

	-- Certain StarterPlayer children are locked (StarterPlayerScripts, StarterCharacterScripts, StarterGear)
	local parent = instance.Parent
	if parent and parent.ClassName == "StarterPlayer" then
		local name = instance.Name
		if name == "StarterPlayerScripts" or name == "StarterCharacterScripts" or name == "StarterGear" then
			return true
		end
	end

	return false
end

--- Utility: Generate or retrieve GUID for instance (use Roblox debug IDs to avoid attribute churn)
function AzulService.getOrCreateGUID(
	instance,
	trackedInstances: { [Instance]: string },
	guidMap: { [string]: Instance },
	usedGuids: { [string]: boolean }
): string
	local cached = trackedInstances[instance]
	if cached then return cached end

	local guid = instance:GetDebugId(0)
	trackedInstances[instance] = guid
	guidMap[guid] = instance
	usedGuids[guid] = true
	return guid
end

--- Utility: Get instance path
function AzulService.getInstancePath(instance: Instance): { string }?
	local path = {}
	local current: Instance? = instance

	while current and current ~= game do
		table.insert(path, 1, current.Name)
		current = current.Parent
	end

	-- If current became nil, the instance is no longer under DataModel
	if current ~= game then return nil end

	return path
end

--- Convert instance to data format
function AzulService.instanceToData(
	instance,
	trackedInstances: { [Instance]: string },
	guidMap: { [string]: Instance },
	usedGuids: { [string]: boolean },
	options: { includeProperties: boolean? }?
): { [string]: any }?
	local guid = AzulService.getOrCreateGUID(instance, trackedInstances, guidMap, usedGuids)
	local path = AzulService.getInstancePath(instance)
	if not path then return nil end

	local parentGuid: string? = nil
	local parent = instance.Parent
	if parent then
		if parent == game then
			parentGuid = "root"
		else
			parentGuid = AzulService.getOrCreateGUID(parent, trackedInstances, guidMap, usedGuids)
		end
	end

	local data: { [string]: any } = {
		guid = guid,
		className = instance.ClassName,
		name = instance.Name,
		path = path,
		parentGuid = parentGuid,
		runContext = AzulService.getSyncedRunContext(instance),
	}

	if AzulService.isScript(instance) then data.source = ScriptEditorService:GetEditorSource(instance) end

	if options and options.includeProperties then
		local properties = Serializer.collectSerializedProperties(instance, {
			getInstanceRefData = function(referenceInstance: Instance)
				local referencePath = AzulService.getInstancePath(referenceInstance)
				if not referencePath then return nil end

				local referenceGuid =
					AzulService.getOrCreateGUID(referenceInstance, trackedInstances, guidMap, usedGuids)
				return {
					guid = referenceGuid,
					path = referencePath,
				}
			end,
		})
		if next(properties) ~= nil then data.properties = properties end

		local attributes = Serializer.collectSerializedAttributes(instance)
		if next(attributes) ~= nil then data.attributes = attributes end

		local tags = Serializer.collectSerializedTags(instance)
		if #tags > 0 then data.tags = tags end
	end

	return data
end

--- Utility: set script source safely (handles large sources via ScriptEditorService)
function AzulService.setScriptSource(scriptInstance: Script | LocalScript | ModuleScript, source: string)
	local okUpdateSource, errUpdateSource = pcall(function()
		ScriptEditorService:UpdateSourceAsync(scriptInstance, function(...) return source end)
	end)

	if not okUpdateSource then
		warn(`[AzulService]: Failed to set script source for {scriptInstance}:`, errUpdateSource)
	end

	return okUpdateSource
end

--- Create/update instance data with dedup tracking (returns data if changed, nil if duplicate)
function AzulService.instanceToDataDedup(
	instance: Instance,
	trackedInstances: { [Instance]: string },
	guidMap: { [string]: Instance },
	usedGuids: { [string]: boolean },
	lastInstanceUpdate: { [string]: { key: string, t: number } }
): { [string]: any }?
	local data = AzulService.instanceToData(instance, trackedInstances, guidMap, usedGuids)
	if not data then return nil end

	local guid = data.guid :: string
	local parentKey = (data.parentGuid :: string?) or ""
	local key = table.concat(data.path :: { string }, "/")
		.. "|"
		.. (data.className :: string)
		.. "|"
		.. (data.name :: string)
		.. "|"
		.. parentKey
		.. "|"
		.. ((data.runContext :: string?) or "")
	local now = tick()
	local last = lastInstanceUpdate[guid]
	if last and last.key == key and now - last.t < 0.05 then
		-- Ignore duplicate bursts from multiple property signals firing at once
		return nil
	end
	lastInstanceUpdate[guid] = { key = key, t = now }

	return data
end

export type InstanceData = {
	guid: string,
	className: string,
	name: string,
	path: { string }, -- ["ReplicatedStorage", "Modules", "Foo"]
	parentGuid: string?, -- parent instance GUID
	source: string?, -- Only present for Script/LocalScript/ModuleScript
	properties: { [string]: any }?, -- Record<string, unknown>;
	attributes: { [string]: any }?, -- Record<string, unknown>;
	tags: { string }?,
}

type MeshData = {
	meshId: string,
	collisionFidelity: Enum.CollisionFidelity,
	renderFidelity: Enum.RenderFidelity,
}

--- Apply snapshot instances to the workspace
function AzulService.applySnapshotInstances(
	instances: { InstanceData },
	destination: { string }?
): (number, number, { [string]: Instance })
	-- Sort instances by path length to make sure parents are created before children
	table.sort(instances, function(a, b) return #a.path < #b.path end)

	--[=[
		Extract MeshId from properties if present and valid. We need to do this before instance creation because MeshId is a special case that requires creating the MeshPart via InsertService with the content ID, and we want to avoid applying it as a normal property which would fail and log errors.
	]=]
	local function extractMeshId(properties: { [string]: any }?): string?
		if type(properties) ~= "table" then return nil end

		-- Roblox migrated MeshId to the Content-typed MeshContent, which is what
		-- current snapshots carry. Pack version 1 sourcemaps still hold MeshId as
		-- a plain content string.
		if properties.MeshContent ~= nil then
			local content = Serializer.deserializeValue(properties.MeshContent)
			if typeof(content) == "Content" then
				local uri = content.Uri
				if type(uri) == "string" and uri ~= "" then return uri end
			end
		end

		if properties.MeshId ~= nil then
			local value = Serializer.deserializeValue(properties.MeshId)
			if type(value) == "string" and value ~= "" then return value end
		end

		return nil
	end

	local function getMeshData(properties: { [string]: any }?): MeshData?
		if type(properties) ~= "table" then return nil end
		local meshId = extractMeshId(properties)
		if not meshId then return nil end
		local collisionFidelity = Enum.CollisionFidelity.Default :: Enum.CollisionFidelity
		local renderFidelity = Enum.RenderFidelity.Automatic :: Enum.RenderFidelity

		if properties["CollisionFidelity"] then
			collisionFidelity = Serializer.deserializeValue(properties["CollisionFidelity"])
		end

		if properties["RenderFidelity"] then
			renderFidelity = Serializer.deserializeValue(properties["RenderFidelity"])
		end

		return {
			meshId = meshId,
			collisionFidelity = collisionFidelity,
			renderFidelity = renderFidelity,
		}
	end

	--[=[
		Strip the MeshId property from instance properties before creating the instance.
	]=]
	local function stripMeshId(properties: { [string]: any }?): { [string]: any }?
		if type(properties) ~= "table" then return nil end
		local filtered = {}
		local hasValues = false
		for key, value in properties do
			if key ~= "MeshId" and key ~= "MeshContent" then
				filtered[key] = value
				hasValues = true
			end
		end
		if not hasValues then return {} end
		return filtered
	end

	local function recreateMeshPart(
		existing: MeshPart,
		meshData: MeshData,
		targetName: string,
		targetParent: Instance?
	): MeshPart?
		local okCreate, newMeshPart = pcall(
			function()
				return InsertService:CreateMeshPartAsync(
					meshData.meshId,
					meshData.collisionFidelity,
					meshData.renderFidelity
				)
			end
		)
		if not okCreate or not newMeshPart then return nil end

		newMeshPart.Name = targetName
		for _, child in existing:GetChildren() do
			child.Parent = newMeshPart
		end
		newMeshPart.Parent = targetParent or existing.Parent
		existing:Destroy()
		return newMeshPart
	end

	--[=[
		Adjust instance paths based on locked container parents. For example, if the snapshot contains an instance targeting StarterPlayerScripts, we need to adjust the path to StarterPlayer/StarterPlayerScripts to account for the fact that StarterPlayerScripts is a protected container that cannot be created or reparented, and always exists under StarterPlayer.
	]=]
	local function computeAdjustedPath(
		pathSegments: { string },
		lockedContainerParentsMap: { [string]: string }
	): ({ string }, string?)
		local adjustedPath = {}
		for i, segment in pathSegments do
			adjustedPath[i] = segment
		end

		local protectedContainerName: string? = nil
		local first = adjustedPath[1]
		local maybeParent = lockedContainerParentsMap[first]
		if maybeParent and maybeParent ~= first then table.insert(adjustedPath, 1, maybeParent) end

		-- Only treat as a protected-container target when the path points to the
		-- container itself (StarterPlayer/<LockedContainer>), not its descendants.
		if #adjustedPath == 2 then
			local second = adjustedPath[2]
			if lockedContainerParentsMap[second] == adjustedPath[1] then protectedContainerName = second end
		end

		return adjustedPath, protectedContainerName
	end

	local siblingOrdinalsByParent: { [Instance]: { [string]: number } } = {}
	local resolvedInstancesByGuid: { [string]: Instance } = {}
	-- Instances created or matched by this snapshot
	local claimedInstances: { [Instance]: true } = {}

	-- Classes the snapshot holds for each same-named sibling group, keyed by parent & path
	local function siblingKey(item: InstanceData): string
		return `{item.parentGuid or ""}\0{table.concat(item.path, "/")}`
	end
	local snapshotClassesBySibling: { [string]: { [string]: true } } = {}
	for _, item in instances do
		local key = siblingKey(item)
		local classes = snapshotClassesBySibling[key] or {}
		classes[item.className] = true
		snapshotClassesBySibling[key] = classes
	end

	local deferredPropertyApplications: { { instance: Instance, properties: { [string]: any }? } } = {}

	local lockedContainerParents = {
		StarterPlayerScripts = "StarterPlayer",
		StarterCharacterScripts = "StarterPlayer",
		StarterGear = "StarterPlayer",
	}

	local created = 0
	local updated = 0
	local fallbackMatchCount = 0

	local function findInstanceByPath(pathSegments: { string }): Instance?
		local current: Instance = game
		for index, segment in pathSegments do
			local nextNode: Instance? = nil

			if index == 1 then
				local okService, service = pcall(function() return game:GetService(segment) end)
				if okService and service then nextNode = service end
			end

			if not nextNode then nextNode = current:FindFirstChild(segment) end
			if not nextNode then return nil end
			current = nextNode
		end

		return current
	end

	local function applyItem(item: InstanceData)
		debugPrint(
			`Processing snapshot instance "{item.name}" ({item.className}) with path {table.concat(item.path, "/")}`
		)

		local adjustedPath, protectedContainerName = computeAdjustedPath(item.path, lockedContainerParents)

		-- Get service candidate for the top-level node
		local serviceCandidate: Instance? = nil
		if #adjustedPath == 1 then
			local okService, service = pcall(function() return game:GetService(adjustedPath[1]) end)
			if okService then serviceCandidate = service end
		end

		-- Compute parent path for lookup/creation and determine parent instance (if any)
		local parentPath = {}
		for i = 1, #adjustedPath - 1 do
			parentPath[i] = adjustedPath[i]
		end

		-- GUIDs only identify instances within this snapshot, never Studio instances (whose DebugIds are per session)
		local parent: Instance? = nil
		if type(item.parentGuid) == "string" and item.parentGuid ~= "" and item.parentGuid ~= "root" then
			parent = resolvedInstancesByGuid[item.parentGuid]
		end
		if not parent then parent = AzulService.getOrCreatePath(parentPath) end

		debugPrint(`Determined parent for instance "{item.name}" ({item.className}): {tostring(parent)}`)

		local targetName = adjustedPath[#adjustedPath]

		local existing: Instance? = serviceCandidate
		if existing then
			fallbackMatchCount += 1
		end

		if not existing then
			-- Counted per parent instance, since same-named parents share a path
			local ordinals = siblingOrdinalsByParent[parent :: Instance] or {}
			siblingOrdinalsByParent[parent :: Instance] = ordinals
			local occurrenceKey = targetName .. "::" .. tostring(item.className)
			local occurrenceOrdinal = (ordinals[occurrenceKey] or 0) + 1
			ordinals[occurrenceKey] = occurrenceOrdinal

			local sameNameChildren = {}
			-- A script that changed class (i.e. Script -> LocalScript) replaces its old self, but never a sibling
			-- this snapshot claimed, or one whose class the snapshot also holds (a later item will claim it)
			local snapshotClasses = snapshotClassesBySibling[siblingKey(item)]
			local classChangedScript: Instance? = nil
			for _, child in (parent :: Instance):GetChildren() do
				if child.Name ~= targetName then continue end
				if child.ClassName == item.className then
					table.insert(sameNameChildren, child)
				elseif
					not classChangedScript
					and AzulService.isScriptClass(item.className)
					and AzulService.isScript(child)
					and not claimedInstances[child]
					and not snapshotClasses[child.ClassName]
				then
					classChangedScript = child
				end
			end

			existing = sameNameChildren[occurrenceOrdinal] or classChangedScript
			if existing then
				fallbackMatchCount += 1
			end
		end

		local instance = existing

		if existing and existing.ClassName ~= item.className then
			local targetIsScript = AzulService.isScriptClass(item.className)
			if targetIsScript then
				if AzulService.isProtectedRobloxContainer(existing) then
					instance = existing
				else
					existing:Destroy()
					instance = nil
				end
			else
				instance = existing
			end
		end

		if not instance and protectedContainerName then
			local protectedParentName = lockedContainerParents[protectedContainerName]
			if protectedParentName then
				local okParent, protectedParent = pcall(function() return game:GetService(protectedParentName) end)
				if okParent and protectedParent then
					local protectedExisting = protectedParent:FindFirstChild(protectedContainerName)
					if protectedExisting then instance = protectedExisting end
				end
			end
		end

		if not instance then -- If we still don't have an existing instance, create it
			local newInstance: Instance
			if item.className == "MeshPart" then
				local meshData = getMeshData(item.properties)
				if meshData then
					local content = Content.fromUri(meshData.meshId)
					local okMesh, meshResult = pcall(
						function()
							return InsertService:CreateMeshPartAsync(
								meshData.meshId,
								meshData.collisionFidelity,
								meshData.renderFidelity
							)
						end
					)

					if okMesh and meshResult then
						newInstance = meshResult
					elseif not okMesh then
						warn(
							`[AzulService]: Failed to create MeshPart for instance "{item.name}" with MeshId "{meshData.meshId}": {tostring(
								meshResult
							)}.`
						)
					end
				end
			end
			if not newInstance then
				local okNew, createdInstance = pcall(function() return Instance.new(item.className) end)
				if okNew and createdInstance then
					newInstance = createdInstance
				else
					newInstance = Instance.new("Folder")
					debugPrint(
						`Failed to create instance of class "{item.className}", created Folder placeholder instead.`
					)
				end
			end
			newInstance.Name = adjustedPath[#adjustedPath]
			newInstance.Parent = parent :: Instance
			instance = newInstance
			created += 1
		else
			if parent and instance.Parent ~= parent and not AzulService.isProtectedRobloxContainer(instance) then
				local okReparent = pcall(function() instance.Parent = parent :: Instance end)
				if not okReparent then
					debugPrint(`Failed to reparent instance "{instance.Name}" ({instance.ClassName}) to target parent.`)
				end
			end

			if not serviceCandidate and not AzulService.isProtectedRobloxContainer(instance) then
				instance.Name = adjustedPath[#adjustedPath]
			end
		end

		if instance then -- Apply properties, attributes, and tags if we have a valid instance
			if item.className == "MeshPart" and instance:IsA("MeshPart") then
				local meshData = getMeshData(item.properties)
				if meshData and meshData.meshId ~= (instance :: MeshPart).MeshId then
					local replaced = recreateMeshPart(instance :: MeshPart, meshData, targetName, parent)
					if replaced then instance = replaced end
				end
			end

			claimedInstances[instance] = true
			if type(item.guid) == "string" and item.guid ~= "" then resolvedInstancesByGuid[item.guid] = instance end

			-- Files only encode the Plugin RunContext, so a record without one means the `.plugin` suffix was dropped
			local recordHasRunContext = type(item.properties) == "table" and item.properties.RunContext ~= nil
			if instance.ClassName == "Script" and not recordHasRunContext then
				local matchedScript = instance :: Script
				if matchedScript.RunContext == Enum.RunContext.Plugin then
					matchedScript.RunContext = Enum.RunContext.Legacy
				end
			end

			local propertiesForApply = item.properties
			if instance:IsA("MeshPart") then propertiesForApply = stripMeshId(propertiesForApply) end

			table.insert(deferredPropertyApplications, {
				instance = instance,
				properties = propertiesForApply,
			})

			Serializer.applySerializedAttributes(instance, item.attributes)
			Serializer.applySerializedTags(instance, item.tags)
		end

		if AzulService.isScriptClass(item.className) and item.source and instance then
			if AzulService.isScript(instance) then
				AzulService.setScriptSource(instance :: Script, item.source)
				updated += 1
			else
				debugPrint(
					`Skipped source apply for non-script instance "{instance.Name}" ({instance.ClassName}) targeting class "{item.className}".`
				)
			end
		end
	end

	-- Isolate each instance so one failure (e.g. a protected Name write) doesn't abort the build before properties are applied
	for _, item in instances do
		local ok, err: string? = pcall(applyItem, item)
		if not ok then warn(`[AzulService]: Skipped snapshot instance "{item.name}" ({item.className}): {err}`) end
	end

	for _, pending in deferredPropertyApplications do
		local ok, err: string? = pcall(function()
			Serializer.applySerializedProperties(pending.instance, pending.properties, {
				resolveInstanceByGuid = function(guid: string): Instance? return resolvedInstancesByGuid[guid] end,
				resolveInstanceByPath = function(pathSegments: { string }): Instance?
					return findInstanceByPath(pathSegments)
				end,
			})
		end)
		if not ok then
			warn(
				`[AzulService]: Failed to apply properties for instance "{pending.instance.Name}" ({pending.instance.ClassName}): {err}`
			)
		end
	end

	debugPrint(
		`Snapshot resolve summary: {fallbackMatchCount} fallback matches, {created} created, {updated} scripts updated`
	)

	return created, updated, resolvedInstancesByGuid
end

--- Find the push config ModuleScript
function AzulService.findPushConfigModule(pushConfigPath: { string }): ModuleScript?
	local current: Instance = game
	for index, segment in pushConfigPath do
		if index == 1 then
			local ok, service = pcall(function() return game:GetService(segment) end)
			if not ok or not service then return nil end
			current = service
		else
			local nextNode = current:FindFirstChild(segment)
			if not nextNode then return nil end
			current = nextNode
		end
	end

	if current and current:IsA("ModuleScript") then return current :: ModuleScript end

	return nil
end

--- Read and validate push config from ModuleScript
function AzulService.readPushConfig(pushConfigPath: { string }): ({ [string]: any }?, string?)
	local module = AzulService.findPushConfigModule(pushConfigPath)
	if not module then return nil, "Push config ModuleScript not found" end
	PlaceConfig.ensureTypes(module)

	-- Clone module to force require to refresh data
	local moduleClone = module:Clone()
	moduleClone.Parent = module.Parent
	module:Destroy()
	module = moduleClone
	--

	local ok, data = pcall(require, module)
	if not ok then return nil, `Failed to require push config: {data}` end

	if type(data) ~= "table" then return nil, "Push config is not a table" end

	debugPrint(`Push config loaded from {module}: {HttpService:JSONEncode(data)}`)

	for key in data do
		if not PlaceConfig.KNOWN_KEYS[key] then
			warn(`[Azul]: Unknown key "{tostring(key)}" in {module:GetFullName()} is ignored`)
		end
	end

	local mappings = {}
	if type(data.pushMappings) == "table" then
		for _, entry in data.pushMappings do
			if type(entry) == "table" and type(entry.source) == "string" and type(entry.destination) == "table" then
				local dest = {}
				for _, seg in entry.destination do
					if type(seg) == "string" and seg ~= "" then table.insert(dest, seg) end
				end

				if #dest > 0 then
					table.insert(mappings, {
						source = entry.source,
						destination = dest,
						destructive = entry.destructive == true,
						rojoMode = entry.rojoMode == true,
						fromSourcemap = if type(entry.fromSourcemap) == "string" and entry.fromSourcemap ~= ""
							then entry.fromSourcemap
							else nil,
					})
				end
			end
		end
	end

	local configPayload = {
		mappings = mappings,
		port = data.port,
		debugMode = data.debugMode,
		deleteOrphansOnConnect = data.deleteOrphansOnConnect,
		packOnExit = if type(data.packOnExit) == "table"
			then {
				enabled = data.packOnExit.enabled == true,
				outputPath = if type(data.packOnExit.outputPath) == "string"
						and data.packOnExit.outputPath ~= ""
					then data.packOnExit.outputPath
					else nil,
			}
			else nil,
	}

	return configPayload, nil
end

function AzulService.parseCommaSeparatedList(str: string): { string }
	local result = {}
	for segment in str:gmatch("([^,]+)") do
		local trimmed = segment:match("^%s*(.-)%s*$")
		if trimmed and trimmed ~= "" then table.insert(result, trimmed) end
	end
	return result
end

return AzulService
