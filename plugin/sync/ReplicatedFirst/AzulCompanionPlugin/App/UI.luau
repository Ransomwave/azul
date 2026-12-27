--[[
	Azul UI Module
	Component-based dock widget UI for the companion plugin
]]

local UI = {}

local AzulService = require("../AzulService")
local Config = require("../Config")
local Enums = require("../Enums")

local fusion = require("../Packages/fusion")
local Assets = require("./Assets")
local Theme = require("./Theme")
local Notifications = require("./Components/Notifications")

-- Registered on the root scope, so they can be used as `scope:Name { ... }`
local Components = {
	Box = require("./Components/Box"),
	Checkbox = require("./Components/Checkbox"),
	Collapsible = require("./Components/Collapsible"),
	Container = require("./Components/Container"),
	Corner = require("./Components/Corner"),
	IconButton = require("./Components/IconButton"),
	Image = require("./Components/Image"),
	Input = require("./Components/Input"),
	List = require("./Components/List"),
	Notifications = Notifications,
	OptionSelector = require("./Components/OptionSelector"),
	Padding = require("./Components/Padding"),
	ScrollingContainer = require("./Components/ScrollingContainer"),
	Slider = require("./Components/Slider"),
	Text = require("./Components/Text"),
	TextButton = require("./Components/TextButton"),
	Toolbar = require("./Components/Plugin/Toolbar"),
	ToolbarButton = require("./Components/Plugin/ToolbarButton"),
	Widget = require("./Components/Plugin/Widget"),
	Window = require("./Components/Plugin/Window"),
}

local Children = fusion.Children
local OnEvent = fusion.OnEvent
local peek = fusion.peek

type Scope = fusion.Scope<typeof(fusion) & typeof(Components)>

UI.__index = UI

export type HelperFunctions = {
	openPlaceConfig: () -> (),
}

export type CallbackFunctions = {
	onStartSync: () -> (),
	onStopSync: () -> (),
	onAutoConnectChanged: (boolean) -> ()?,
	onDebugModeChanged: (boolean) -> ()?,
	onSilentModeChanged: (boolean) -> ()?,
	onConfigChanged: (string, any) -> (),
	onAddressChanged: (string) -> (),
	onPlaceConfigOverridden: (boolean) -> (),
	onAddressRefresh: () -> (),
	onSettingsScopeChanged: (string) -> (),
	onSourcemapReload: () -> (),
}

export type FilterMigrationCallbacks = {
	onOpenConfig: () -> (),
	onDiscard: () -> (),
}

type AzulUI = {
	plugin: Plugin,
	-- Owns every state object and instance the UI creates; cleaned up on unload
	scope: Scope,
	config: { any },
	callbacks: CallbackFunctions,
	LOGO: string,
	LOGO_SYNCED: string,
	settingsScope: string,

	isSyncEnabled: boolean,
	closeFilterMigration: (() -> ())?,

	azulWidget: DockWidgetPluginGui,
	notify: Notifications.Notify,
	connectButton: PluginToolbarButton,

	icon: fusion.Value<string>,
	isOpen: fusion.Value<boolean>,
	isSettingsOpen: fusion.Value<boolean>,
	syncEnabled: fusion.Value<boolean>,
	handshakeComplete: fusion.Value<boolean>,
	autoConnect: fusion.Value<boolean>,
	debugMode: fusion.Value<boolean>,
	silentMode: fusion.Value<boolean>,
	notifications: fusion.Value<boolean>,
	notificationSounds: fusion.Value<boolean>,
	autoOpenModal: fusion.Value<boolean>,
	syncReminders: fusion.Value<boolean>,
	streamSoloOutput: fusion.Value<boolean>,
	settingsScopeValue: fusion.Value<string>,

	address: fusion.Value<string>,
	addressRef: fusion.Value<TextBox?>,
	-- Port set by the place config, if any
	placePort: fusion.Value<number?>,
	isPlaceConfigOverridden: fusion.Value<boolean>,

	defaultAddressRef: fusion.Value<TextBox?>,
	heartbeat: fusion.Value<number>,
	batchIdleRef: fusion.Value<TextBox?>,
	scriptDebounceRef: fusion.Value<TextBox?>,

	maxHandshakes: fusion.Value<number>,
	maxReconnections: fusion.Value<number>,
	reconnectionInterval: fusion.Value<number>,

	GetSyncState: (AzulUI) -> boolean,
	UpdateSyncState: (AzulUI, boolean) -> (),
	UpdateHandshakeState: (AzulUI, boolean) -> (),
	UpdateConfig: (AzulUI) -> (),
	UpdateAddress: (AzulUI, string, number?, boolean) -> (),
	SetSettingsScope: (AzulUI, any) -> (),
	Notify: (AzulUI, string, number?, { Notifications.Action }?) -> (),
	OpenFilterMigration: (AzulUI, string, FilterMigrationCallbacks) -> (),
}

--- Width of the link that chooses between the user's own address and the one from the place config
local ADDRESS_LINK_WIDTH = 110

--- Options of the settings scope selector
local SCOPE_LABELS = {
	[Enums.scope.GLOBAL] = "Every Place",
	[Enums.scope.PROJECT] = "This Place",
}

UI.logo = "rbxassetid://134336592598474"
UI.syncedLogo = "rbxassetid://103599828888609"

local function debugPrint(...)
	if not Config.DEBUG_MODE then return end
	print(`[🐛 Azul::{script}]: `, ...)
end

--- Utility function to validate number input from TextBoxes. If the number is valid, it calls the provided callback with the number value.
local function validateNumberInput(newValue: string, callback: (number) -> ())
	local numberValue = tonumber(newValue)

	if not numberValue then
		warn(`[Azul]: "{newValue}" isn't a number, so the setting didn't change`)
		return
	end

	if numberValue <= 0 then
		warn(`[Azul]: Enter a number above 0 instead of {newValue}`)
		return
	end

	callback(numberValue)
end

--- A titled group of settings, collapsed until it's clicked
local function settingsGroup(scope: Scope, title: string, children: { any })
	return scope:Collapsible {
		Title = title,
		Elements = {
			scope:Container {
				Size = UDim2.fromScale(1, 0),
				[Children] = {
					scope:Padding { Padding = Theme.Padding },
					scope:List { Spacing = 8 },
					children,
				},
			},
		},
	}
end

local function infoText(scope: Scope, text: fusion.UsedAs<string>, size: UDim2?)
	return scope:Text {
		Text = text,
		TextSize = Theme.TextSize.Small,
		Color = Theme.Colors.TextDimmed,
		RichText = true,
		TextWrapped = true,
		Size = size or UDim2.fromScale(1, 0),
		AutomaticSize = Enum.AutomaticSize.Y,
	}
end

local function labeledToggle(
	scope: Scope,
	label: string,
	description: string,
	value: fusion.Value<boolean>,
	changed: (boolean) -> ()
)
	return scope:Container {
		Size = UDim2.fromScale(1, 0),
		[Children] = {
			scope:List {
				FillDirection = Enum.FillDirection.Horizontal,
				VerticalAlignment = Enum.VerticalAlignment.Center,
				Spacing = 10,
			},
			scope:Checkbox {
				Value = value,
				Changed = changed,
			},
			scope:Container {
				Size = UDim2.new(1, -Theme.CompSizeY.Medium - 10, 0, 0),
				[Children] = {
					scope:List { Spacing = 0 },
					scope:Text {
						Text = label,
						TextSize = Theme.TextSize.Medium,
					},
					infoText(scope, description),
				},
			},
		},
	}
end

local function labeledInput(scope: Scope, label: string, ref: fusion.Value<TextBox?>, props: { [string]: any })
	local input = scope:Input {
		Text = props.Text or "",
		PlaceholderText = props.Placeholder or "",
		TextWrapped = props.TextWrapped or false,
		MultiLine = props.MultiLine or false,
		ClearTextOnFocus = false,
		Size = UDim2.fromScale(1, 1),
		Changed = props.Changed,
		Finished = props.Finished,
	}
	ref:set(input)

	return scope:Container {
		Size = UDim2.fromScale(1, 0),
		AutomaticSize = Enum.AutomaticSize.Y,
		[Children] = {
			scope:List {
				Spacing = 4,
			},
			scope:Text {
				Text = label,
				TextSize = Theme.TextSize.Small,
				Color = Theme.Colors.TextDimmed,
				AutomaticSize = Enum.AutomaticSize.XY,
			},
			scope:Box {
				Size = props.BoxSize or UDim2.new(1, 0, 0, Theme.CompSizeY.Medium),
				AutomaticSize = Enum.AutomaticSize.None,
				[Children] = {
					scope:Padding {
						Padding = 6,
						Vertical = false,
					},
					input,
				},
			},
			if props.Description then infoText(scope, props.Description) else nil,
		},
	}
end

local function labeledSlider(scope: Scope, label: string, props: { [string]: any })
	return scope:Container {
		Size = UDim2.fromScale(1, 0),
		AutomaticSize = Enum.AutomaticSize.Y,
		[Children] = {
			scope:List {
				Spacing = 4,
			},
			scope:Text {
				Text = label,
				TextSize = Theme.TextSize.Small,
				Color = Theme.Colors.TextDimmed,
				AutomaticSize = Enum.AutomaticSize.XY,
			},
			scope:Slider(props),
		},
	}
end

--- The Daemon's address above the Connect button, with an explanation if the place config sets it
local function addressField(scope: Scope, ui: AzulUI)
	local isEditable = scope:Computed(function(use)
		local isSetByPlace = use(ui.placePort) ~= nil and not use(ui.isPlaceConfigOverridden)
		return not isSetByPlace and not use(ui.handshakeComplete)
	end)

	local input = scope:Input {
		Text = peek(ui.address),
		PlaceholderText = "host:port",
		Size = UDim2.fromScale(1, 1),
		TextEditable = isEditable,
		TextTransparency = scope:Computed(function(use) return if use(isEditable) then 0 else 0.4 end),
		Finished = function(text)
			-- Read-only text can still be focused, to select it
			if peek(isEditable) and text ~= peek(ui.address) then ui.callbacks.onAddressChanged(text) end
		end,
	}
	ui.addressRef:set(input)

	local explanation = scope:Computed(function(use)
		local placePort = use(ui.placePort)
		if not use(ui.isPlaceConfigOverridden) then return "Set by the place config" end

		local ownPort = use(ui.address):match(":(%d+)")
		local text = `The place config uses port {placePort}`
		return if ownPort and tonumber(ownPort) ~= placePort
			then `{text}. To use yours, run <b>azul --port {ownPort}</b>.`
			else text
	end)

	local isExplained = scope:Computed(function(use) return use(ui.placePort) ~= nil end)

	return scope:Box {
		Size = UDim2.fromScale(1, 0),
		BorderColor = scope:Computed(
			function(use)
				return use(if use(ui.isPlaceConfigOverridden) then Theme.Colors.Brand else Theme.Colors.Border)
			end
		),
		[Children] = {
			scope:List { Spacing = 0 },
			scope:Container {
				Size = UDim2.new(1, 0, 0, Theme.CompSizeY.Large),
				AutomaticSize = Enum.AutomaticSize.None,
				[Children] = {
					scope:Padding { Vertical = false },
					input,
				},
			},
			scope:Container {
				Size = UDim2.fromScale(1, 0),
				BackgroundColor3 = Theme.Colors.ActiveBackground,
				BackgroundTransparency = 0,
				Visible = isExplained,
				[Children] = {
					scope:Corner {},
					-- Squares off the top corners, where the message meets the input
					scope:New "Frame" {
						Size = UDim2.new(1, 0, 0, Theme.CornerRadius),
						BackgroundColor3 = Theme.Colors.ActiveBackground,
						BorderSizePixel = 0,
					},
					scope:Container {
						Size = UDim2.fromScale(1, 0),
						[Children] = {
							scope:Padding { Left = Theme.Padding, Right = Theme.Padding, Top = 5, Bottom = 5 },
							scope:List {
								FillDirection = Enum.FillDirection.Horizontal,
								VerticalAlignment = Enum.VerticalAlignment.Center,
								Spacing = 0,
							},
							infoText(scope, explanation, UDim2.new(1, -ADDRESS_LINK_WIDTH, 0, 0)),
							scope:New "TextButton" {
								Text = scope:Computed(
									function(use)
										return if use(ui.isPlaceConfigOverridden)
											then "Use Place Config"
											else "Use My Own"
									end
								),
								FontFace = Theme.Fonts.Bold,
								TextSize = Theme.TextSize.Small,
								TextColor3 = Theme.Colors.Brand,
								TextXAlignment = Enum.TextXAlignment.Right,
								BackgroundTransparency = 1,
								Size = UDim2.fromOffset(ADDRESS_LINK_WIDTH, 20),
								Visible = scope:Computed(function(use) return not use(ui.handshakeComplete) end),
								[OnEvent "Activated"] = function()
									ui.callbacks.onPlaceConfigOverridden(not peek(ui.isPlaceConfigOverridden))
								end,
							},
						},
					},
				},
			},
		},
	}
end

--- The reconnection slider's minimum (0) stands for infinite attempts, stored in config as -1.
local function toReconnectionSlider(value: number): number return if value == -1 then 0 else value end

--[=[
	Initializes the plugin UI, sets up callbacks, and manages sync state
]=]
function UI.new(plugin, callbacks, settingsScope, helpers): AzulUI
	local self = {} :: AzulUI
	setmetatable(self, UI)

	-- Store references
	self.plugin = plugin
	self.callbacks = callbacks
	self.LOGO = UI.logo
	self.LOGO_SYNCED = UI.syncedLogo
	self.settingsScope = settingsScope

	-- Track sync enabled state locally
	self.isSyncEnabled = false

	local scope = fusion.scoped(fusion, Components)
	self.scope = scope
	plugin.Unloading:Once(function() fusion.doCleanup(scope) end)

	self.icon = scope:Value(self.LOGO)
	self.isOpen = scope:Value(Config.AUTO_OPEN_MODAL and true or false)
	self.isSettingsOpen = scope:Value(false)
	self.syncEnabled = scope:Value(false)
	self.handshakeComplete = scope:Value(false)
	self.autoConnect = scope:Value(Config.AUTO_CONNECT)
	self.debugMode = scope:Value(Config.DEBUG_MODE)
	self.silentMode = scope:Value(Config.SILENT_MODE)
	self.notifications = scope:Value(Config.NOTIFICATIONS)
	self.notificationSounds = scope:Value(Config.NOTIFICATION_SOUNDS)
	self.autoOpenModal = scope:Value(Config.AUTO_OPEN_MODAL)
	self.syncReminders = scope:Value(Config.SYNC_REMINDERS)
	self.streamSoloOutput = scope:Value(Config.STREAM_SOLO_OUTPUT)
	self.settingsScopeValue = scope:Value(SCOPE_LABELS[settingsScope])

	self.address = scope:Value(Config.DEFAULT_ADDRESS)
	self.addressRef = scope:Value(nil)
	self.placePort = scope:Value(nil)
	self.isPlaceConfigOverridden = scope:Value(false)
	self.defaultAddressRef = scope:Value(nil)
	self.heartbeat = scope:Value(Config.HEARTBEAT_INTERVAL)
	self.batchIdleRef = scope:Value(nil)
	self.scriptDebounceRef = scope:Value(nil)

	self.maxHandshakes = scope:Value(Config.MAX_HANDSHAKES)
	self.maxReconnections = scope:Value(toReconnectionSlider(Config.MAX_RECONNECTIONS))
	self.reconnectionInterval = scope:Value(Config.RECONNECTION_INTERVAL)

	self.connectButton = scope:ToolbarButton {
		Toolbar = scope:Toolbar {
			Name = "Azul",
		},
		Name = "Azul",
		ToolTip = "Open Azul",
		Image = self.icon,
		[OnEvent "Click"] = function() self.isOpen:set(not peek(self.isOpen)) end,
	}

	local widget = scope:Widget {
		Name = "Azul",
		Id = "Azul",
		MinimumSize = Vector2.new(300, 300),
		FloatingSize = Vector2.new(345, 400),
		InitialDockTo = Enum.InitialDockState.Float,
		InitialEnabled = Config.AUTO_OPEN_MODAL and true or false,
		Enabled = self.isOpen,
		[Children] = {
			scope:Container {
				Size = UDim2.fromScale(1, 1),
				AutomaticSize = Enum.AutomaticSize.None,
				BackgroundColor3 = Theme.Colors.Background,
				BackgroundTransparency = 0,
				[OnEvent "MouseEnter"] = function() self.callbacks.onAddressRefresh() end, -- The place config may have been edited
				[Children] = {
					scope:ScrollingContainer {
						ScrollBar = true,
						Visible = scope:Computed(function(use) return not use(self.isSettingsOpen) end),
						[Children] = {
							scope:Padding { Padding = Theme.WidgetPadding },
							scope:List { Spacing = Theme.ListSpacing },
							scope:Container {
								Size = UDim2.new(1, 0, 0, Theme.TextSize.Heading),
								AutomaticSize = Enum.AutomaticSize.None,
								[Children] = {
									scope:Container {
										Size = UDim2.fromScale(1, 1),
										AutomaticSize = Enum.AutomaticSize.None,
										[Children] = {
											scope:List {
												FillDirection = Enum.FillDirection.Horizontal,
												HorizontalAlignment = Enum.HorizontalAlignment.Center,
												VerticalAlignment = Enum.VerticalAlignment.Center,
												Spacing = 10,
											},
											scope:Image {
												Size = UDim2.fromOffset(36, 36),
												Image = self.icon,
											},
											scope:Text {
												Text = "Azul",
												FontFace = Theme.Fonts.Mono,
												TextSize = Theme.TextSize.Heading,
											},
										},
									},
									scope:IconButton {
										AnchorPoint = Vector2.new(1, 0.5),
										Position = UDim2.fromScale(1, 0.5),
										Size = UDim2.fromOffset(Theme.CompSizeY.Medium, Theme.CompSizeY.Medium),
										Icon = Assets.Icons.Settings,
										Activated = function() self.isSettingsOpen:set(true) end,
									},
								},
							},
							addressField(scope, self),
							scope:TextButton {
								Text = scope:Computed(function(use)
									if not use(self.syncEnabled) then return "Connect" end
									if use(self.handshakeComplete) then return "Disconnect" end
									return "Connecting..."
								end),
								Size = UDim2.new(1, 0, 0, Theme.CompSizeY.Large),
								Solid = true,
								Activated = function()
									if peek(self.syncEnabled) then
										self.callbacks.onStopSync()
									else
										self.callbacks.onStartSync()
									end
								end,
							},
							scope:Container {
								Size = UDim2.fromScale(1, 0),
								[Children] = {
									scope:List { Spacing = 6 },
									scope:TextButton {
										Text = "Open Place Config",
										Size = UDim2.new(1, 0, 0, Theme.CompSizeY.Large),
										Activated = function() helpers.openPlaceConfig() end,
									},
									infoText(
										scope,
										"Choose the port, what to sync, and more for everyone who works on this Place"
									),
								},
							},
						},
					},
					scope:ScrollingContainer {
						ScrollBar = true,
						Visible = self.isSettingsOpen,
						[Children] = {
							scope:Padding { Padding = Theme.WidgetPadding },
							scope:List { Spacing = Theme.ListSpacing },
							scope:Container {
								Size = UDim2.new(1, 0, 0, Theme.TextSize.Heading),
								AutomaticSize = Enum.AutomaticSize.None,
								[Children] = {
									scope:List {
										FillDirection = Enum.FillDirection.Horizontal,
										VerticalAlignment = Enum.VerticalAlignment.Center,
										Spacing = 10,
									},
									scope:TextButton {
										Text = "←",
										Size = UDim2.fromOffset(Theme.CompSizeY.Medium, Theme.CompSizeY.Medium),
										Activated = function() self.isSettingsOpen:set(false) end,
									},
									scope:Text {
										Text = "Settings",
										FontFace = Theme.Fonts.Bold,
									},
								},
							},
							scope:Container {
								Size = UDim2.fromScale(1, 0),
								[Children] = {
									scope:List { Spacing = 6 },
									scope:Text {
										Text = "Save these settings for",
										TextSize = Theme.TextSize.Medium,
									},
									scope:OptionSelector {
										Options = {
											SCOPE_LABELS[Enums.scope.GLOBAL],
											SCOPE_LABELS[Enums.scope.PROJECT],
										},
										Value = self.settingsScopeValue,
										Selected = function(option)
											self.callbacks.onSettingsScopeChanged(
												if option == SCOPE_LABELS[Enums.scope.GLOBAL]
													then Enums.scope.GLOBAL
													else Enums.scope.PROJECT
											)
										end,
									},
									scope:Container {
										Size = UDim2.fromScale(1, 0),
										Visible = scope:Computed(
											function(use)
												return use(self.settingsScopeValue) == SCOPE_LABELS[Enums.scope.PROJECT]
											end
										),
										[Children] = infoText(
											scope,
											"Open on Startup, Sync Reminders, Debug Mode, Silent Mode and Default Address still apply to every Place"
										),
									},
								},
							},
							labeledToggle(
								scope,
								"Auto Connect",
								"Connects as soon as Azul is running",
								self.autoConnect,
								function(newValue)
									Config.AUTO_CONNECT = newValue
									if self.callbacks.onAutoConnectChanged then
										self.callbacks.onAutoConnectChanged(newValue)
									end
								end
							),
							labeledToggle(
								scope,
								"Stream Playtest Output",
								"Shows the Output of playtests in your terminal",
								self.streamSoloOutput,
								function(newValue)
									Config.STREAM_SOLO_OUTPUT = newValue
									self.callbacks.onConfigChanged("STREAM_SOLO_OUTPUT", newValue)
								end
							),
							labeledToggle(
								scope,
								"Open on Startup",
								"Opens this window when you open a Place",
								self.autoOpenModal,
								function(newValue)
									Config.AUTO_OPEN_MODAL = newValue
									self.callbacks.onConfigChanged("AUTO_OPEN_MODAL", newValue)
								end
							),
							settingsGroup(scope, "Notifications", {
								labeledToggle(
									scope,
									"Notifications",
									"Tells you when Azul connects, disconnects, or has a problem",
									self.notifications,
									function(newValue)
										Config.NOTIFICATIONS = newValue
										self.callbacks.onConfigChanged("NOTIFICATIONS", newValue)
									end
								),
								labeledToggle(
									scope,
									"Notification Sounds",
									"Plays a sound with each notification",
									self.notificationSounds,
									function(newValue)
										Config.NOTIFICATION_SOUNDS = newValue
										self.callbacks.onConfigChanged("NOTIFICATION_SOUNDS", newValue)
									end
								),
								labeledToggle(
									scope,
									"Sync Reminders",
									"Offers to connect when you open a Place you've synced before",
									self.syncReminders,
									function(newValue)
										Config.SYNC_REMINDERS = newValue
										self.callbacks.onConfigChanged("SYNC_REMINDERS", newValue)
									end
								),
							}),
							settingsGroup(scope, "Advanced", {
								scope:Container {
									Size = UDim2.fromScale(1, 0),
									[Children] = {
										scope:List { Spacing = 4 },
										scope:TextButton {
											Text = "Resync Place",
											Size = UDim2.new(1, 0, 0, Theme.CompSizeY.Medium),
											Activated = function() self.callbacks.onSourcemapReload() end,
										},
										infoText(
											scope,
											"Sends everything from Studio again. Use it if your files or sourcemap look out of date."
										),
									},
								},
								labeledToggle(
									scope,
									"Debug Mode",
									"Prints extra details to the Output, for bug reports",
									self.debugMode,
									function(newValue)
										Config.DEBUG_MODE = newValue
										if self.callbacks.onDebugModeChanged then
											self.callbacks.onDebugModeChanged(newValue)
										end
									end
								),
								labeledToggle(
									scope,
									"Silent Mode",
									"Prints only warnings and errors to the Output",
									self.silentMode,
									function(newValue)
										Config.SILENT_MODE = newValue
										if self.callbacks.onSilentModeChanged then
											self.callbacks.onSilentModeChanged(newValue)
										end
									end
								),
								labeledInput(scope, "Default Address", self.defaultAddressRef, {
									Description = "Used by Places without their own address",
									Text = Config.DEFAULT_ADDRESS,
									Finished = function(text)
										if text == "" then return end
										self.callbacks.onConfigChanged("DEFAULT_ADDRESS", text)
										self.callbacks.onAddressRefresh()
									end,
								}),
								labeledSlider(scope, "Check Connection Every (seconds)", {
									Value = self.heartbeat,
									Min = 5,
									Max = 120,
									Step = 5,
									Changed = function(value)
										self.callbacks.onConfigChanged("HEARTBEAT_INTERVAL", value)
									end,
								}),
								labeledInput(scope, "Wait Before Sending Changes (seconds)", self.batchIdleRef, {
									Text = tostring(Config.BATCH_IDLE_WINDOW),
									Finished = function(text)
										if text == "" then return end
										validateNumberInput(
											text,
											function(value) self.callbacks.onConfigChanged("BATCH_IDLE_WINDOW", value) end
										)
									end,
								}),
								labeledInput(scope, "Wait After You Stop Typing (seconds)", self.scriptDebounceRef, {
									Text = tostring(Config.SCRIPT_CHANGE_DEBOUNCE),
									Finished = function(text)
										if text == "" then return end
										validateNumberInput(
											text,
											function(value)
												self.callbacks.onConfigChanged("SCRIPT_CHANGE_DEBOUNCE", value)
											end
										)
									end,
								}),
								labeledSlider(scope, "Tries per Connection", {
									Value = self.maxHandshakes,
									Min = 1,
									Max = 10,
									Changed = function(value) self.callbacks.onConfigChanged("MAX_HANDSHAKES", value) end,
								}),
								labeledSlider(scope, "Auto Connect Tries", {
									Value = self.maxReconnections,
									Min = 0,
									Max = 10,
									Format = function(value) return if value == 0 then "∞" else tostring(value) end,
									Changed = function(value)
										self.callbacks.onConfigChanged(
											"MAX_RECONNECTIONS",
											if value == 0 then -1 else value
										)
									end,
								}),
								labeledSlider(scope, "Time Between Auto Connect Tries (seconds)", {
									Value = self.reconnectionInterval,
									Min = 1,
									Max = 60,
									Changed = function(value)
										self.callbacks.onConfigChanged("RECONNECTION_INTERVAL", value)
									end,
								}),
							}),
							scope:Text {
								Text = `Azul Plugin v{AzulService.VERSION}`,
								TextSize = Theme.TextSize.Small,
								Color = Theme.Colors.TextDimmed,
							},
						},
					},
				},
			},
		},
	}

	self.azulWidget = widget

	self.notify = scope:Notifications {
		Logo = self.icon,
		SoundParent = widget,
	}

	scope:Observer(self.isOpen):onChange(function()
		self.connectButton:SetActive(peek(self.isOpen))
		if peek(self.isOpen) then self.callbacks.onAddressRefresh() end
	end)

	self.connectButton:SetActive(peek(self.isOpen))

	return self
end

function UI:GetSyncState() return self.isSyncEnabled end

function UI:UpdateSyncState(enabled: boolean)
	self.isSyncEnabled = enabled
	self.syncEnabled:set(enabled)
	self.icon:set(if enabled then self.LOGO_SYNCED else self.LOGO)
	if not enabled then self.handshakeComplete:set(false) end
end

function UI:UpdateHandshakeState(complete: boolean)
	self.handshakeComplete:set(complete)
	if complete and self.closeFilterMigration then self.closeFilterMigration() end
end

--[=[
	Shows a pop-up notification for `timeout` seconds with optional `actions` buttons, unless notifications are disabled.
]=]
function UI:Notify(text: string, timeout: number?, actions: { Notifications.Action }?)
	if not Config.NOTIFICATIONS then return end
	self.notify(text, timeout, Config.NOTIFICATION_SOUNDS, actions)
end

--[=[
	Opens a window that asks the user to move their old filters, given as a `sync` section, to the place config.
	It closes once the plugin connects.
]=]
function UI:OpenFilterMigration(syncSnippet: string, callbacks: FilterMigrationCallbacks)
	if self.closeFilterMigration then self.closeFilterMigration() end

	local scope = self.scope:innerScope()

	local function paragraph(text: string)
		return scope:Text {
			Text = text,
			TextSize = Theme.TextSize.Medium,
			TextWrapped = true,
			Size = UDim2.fromScale(1, 0),
			AutomaticSize = Enum.AutomaticSize.Y,
		}
	end

	local snippetBox: TextBox
	snippetBox = scope:Input {
		Text = syncSnippet,
		FontFace = Theme.Fonts.Mono,
		TextSize = Theme.TextSize.Small,
		TextEditable = false,
		TextWrapped = true,
		MultiLine = true,
		Size = UDim2.fromScale(1, 0),
		AutomaticSize = Enum.AutomaticSize.Y,
		Started = function()
			snippetBox.SelectionStart = 1
			snippetBox.CursorPosition = #syncSnippet + 1
		end,
	}

	local closeWindow = scope:Window {
		Id = "AzulFilterMigration",
		Title = "Azul - Move Your Filters",
		Size = Vector2.new(520, 460),
		MinimumSize = Vector2.new(400, 300),
		Content = {
			paragraph(
				"Filters are now in the place config, so everyone who syncs this Place uses the same ones. To connect, move yours there first."
			),
			paragraph("1. Click the text below and copy it."),
			scope:Box {
				Size = UDim2.fromScale(1, 0),
				AutomaticSize = Enum.AutomaticSize.Y,
				[Children] = {
					scope:Padding { Padding = Theme.Padding },
					snippetBox,
				},
			},
			paragraph("2. Open the config and paste it inside the <b>config</b> table."),
			paragraph("3. Connect again."),
			infoText(
				scope,
				"To use Azul's defaults in this Place instead, add <b>sync = {}</b>. The delete button removes your old filters for every Place, even ones you haven't moved yet."
			),
		},
		Buttons = {
			{
				Text = "Delete for Every Place",
				Activated = function()
					self.closeFilterMigration()
					callbacks.onDiscard()
				end,
			},
			{ Text = "Open Config", Activated = callbacks.onOpenConfig },
		},
	}

	self.closeFilterMigration = function()
		self.closeFilterMigration = nil
		closeWindow()
		fusion.doCleanup(scope)
	end
end

function UI:SetSettingsScope(scope)
	self.settingsScope = scope
	self.settingsScopeValue:set(SCOPE_LABELS[scope])
end

--- Shows the address the plugin connects to, and whether it comes from the place config
function UI:UpdateAddress(address: string, placePort: number?, isPlaceConfigOverridden: boolean)
	self.address:set(address)
	self.placePort:set(placePort)
	self.isPlaceConfigOverridden:set(isPlaceConfigOverridden)

	local addressInput = peek(self.addressRef)
	if addressInput and not addressInput:IsFocused() then addressInput.Text = address end
end

function UI:UpdateConfig()
	self = self :: AzulUI

	self.autoConnect:set(Config.AUTO_CONNECT)
	self.debugMode:set(Config.DEBUG_MODE)
	self.silentMode:set(Config.SILENT_MODE)
	self.notifications:set(Config.NOTIFICATIONS)
	self.notificationSounds:set(Config.NOTIFICATION_SOUNDS)
	self.autoOpenModal:set(Config.AUTO_OPEN_MODAL)
	self.syncReminders:set(Config.SYNC_REMINDERS)
	self.streamSoloOutput:set(Config.STREAM_SOLO_OUTPUT)
	self.settingsScopeValue:set(SCOPE_LABELS[self.settingsScope])

	local defaultAddressInput = peek(self.defaultAddressRef)
	if defaultAddressInput then defaultAddressInput.Text = Config.DEFAULT_ADDRESS end

	self.heartbeat:set(Config.HEARTBEAT_INTERVAL)

	local batchIdleInput = peek(self.batchIdleRef)
	if batchIdleInput then batchIdleInput.Text = tostring(Config.BATCH_IDLE_WINDOW) end

	local scriptDebounceInput = peek(self.scriptDebounceRef)
	if scriptDebounceInput then scriptDebounceInput.Text = tostring(Config.SCRIPT_CHANGE_DEBOUNCE) end

	self.maxHandshakes:set(Config.MAX_HANDSHAKES)
	self.maxReconnections:set(toReconnectionSlider(Config.MAX_RECONNECTIONS))
	self.reconnectionInterval:set(Config.RECONNECTION_INTERVAL)
end

return UI
