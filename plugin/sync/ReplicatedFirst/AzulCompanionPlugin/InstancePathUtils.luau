--!strict

--[[
	InstancePathUtils - Converts between instances and their path segments from the DataModel.
]]

local InstancePathUtils = {}

--[=[
	Builds the path from the DataModel down to an instance.
	@param instance Instance - The instance to locate
	@return { string }? - Path segments, or nil when the instance is not under the DataModel
]=]
function InstancePathUtils.getInstancePath(instance: Instance): { string }?
	local reversedPath = {}
	local current: Instance? = instance

	while current and current ~= game do
		table.insert(reversedPath, current.Name)
		current = current.Parent
	end

	if current ~= game then return nil end

	local path = table.create(#reversedPath)
	for index = #reversedPath, 1, -1 do
		table.insert(path, reversedPath[index])
	end
	return path
end

--[=[
	Walks a path from the DataModel down to an instance. The first segment is resolved as a service, so services that
	aren't loaded yet are created rather than missed.
	@param pathSegments { string } - Path segments to follow
	@return Instance? - The instance at that path, or nil when a segment is missing or isn't a string
]=]
function InstancePathUtils.findInstanceByPath(pathSegments: { string }): Instance?
	local current: Instance = game
	for index, segment in pathSegments do
		if type(segment) ~= "string" then return nil end

		local nextNode: Instance? = nil
		if index == 1 then
			local ok, service = pcall(function() return game:GetService(segment :: any) end)
			if ok and service then nextNode = service end
		end

		if not nextNode then nextNode = current:FindFirstChild(segment) end
		if not nextNode then return nil end
		current = nextNode
	end

	return current
end

return InstancePathUtils
