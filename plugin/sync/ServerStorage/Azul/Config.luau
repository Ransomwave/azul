--!strict
-- Per-place Daemon configuration
-- This configuration is sent to the Daemon on sync. It can be used to specify settings for this Place, such as push mappings.

-- More info:
-- https://azul.ransomwave.games/advanced/place-daemon-config/

local Types = require(script.PlaceConfigTypes)

local config: Types.Config = {
	port = 8888,
	
	sync = {
		services = { 
			--"ReplicatedStorage"
			"ReplicatedFirst"
		},
	},
	
	pushMappings = {
		{
			source = "./packages/roblox",
			destination = { "ReplicatedFirst", "AzulCompanionPlugin", "Packages" },
			destructive = true,
			rojoMode = true,
		}
	},
	
	packOnExit = {
		enabled = true,
		outputPath = `plugin.sourcemap.json`
	}
}

return config
