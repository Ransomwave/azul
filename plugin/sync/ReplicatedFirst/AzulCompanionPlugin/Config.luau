configTable = {
	DEFAULT_ADDRESS = "localhost:29850", -- Used by Places without their own address

	-- Auto-Reconnect Settings
	MAX_HANDSHAKES = 5, -- Maximum handshake attempts per connection
	MAX_RECONNECTIONS = -1, -- Maximum total reconnection attempts before giving up (-1 for infinite)
	RECONNECTION_INTERVAL = 5,

	HEARTBEAT_INTERVAL = 30,
	BATCH_IDLE_WINDOW = 0.1,
	SCRIPT_CHANGE_DEBOUNCE = 0.35,

	AUTO_CONNECT = false,
	DEBUG_MODE = false,
	SILENT_MODE = false,
	NOTIFICATIONS = true,
	NOTIFICATION_SOUNDS = true,
	AUTO_OPEN_MODAL = true,
	SYNC_REMINDERS = true, -- Remind to sync when opening a previously synced Place
	STREAM_SOLO_OUTPUT = false,
}

return configTable
