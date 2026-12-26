--!strict
--[[
	Floating Studio window with scrolling content and a row of buttons at the bottom.
	It opens as soon as it's created. The returned function closes it, as does its own close button.
]]

local Azul = script:FindFirstAncestor("AzulCompanionPlugin")
local App = Azul.App
local Components = App.Components

local Fusion = require(Azul.Packages.fusion)

local Theme = require(App.Theme)

local Container = require(Components.Container)
local List = require(Components.List)
local Padding = require(Components.Padding)
local ScrollingContainer = require(Components.ScrollingContainer)
local TextButton = require(Components.TextButton)
local Widget = require(Components.Plugin.Widget)

local Children = Fusion.Children

type Scope = Fusion.Scope<typeof(Fusion)>

local FOOTER_HEIGHT = Theme.CompSizeY.Large + Theme.WidgetPadding * 2

export type Button = {
	Text: string,
	Activated: () -> (),
}

type Props = {
	--- Identifies the window to Studio, which remembers its size and position
	Id: string,
	Title: string,
	Size: Vector2,
	MinimumSize: Vector2,
	--- Shown from left to right, the last one solid
	Buttons: { Button },
	Content: { Instance },
}

return function(outerScope: Scope, props: Props): () -> ()
	local scope = outerScope:innerScope {
		Container = Container,
		List = List,
		Padding = Padding,
		ScrollingContainer = ScrollingContainer,
		TextButton = TextButton,
		Widget = Widget,
	}

	local closed = false
	local function close()
		if closed then return end
		closed = true
		Fusion.doCleanup(scope)
	end

	local buttons: { Instance } = {}
	for index, button in props.Buttons do
		buttons[index] = scope:TextButton {
			Text = button.Text,
			Solid = index == #props.Buttons,
			LayoutOrder = index,
			Activated = button.Activated,
		}
	end

	local widget = scope:Widget {
		Name = props.Title,
		Id = props.Id,
		FloatingSize = props.Size,
		MinimumSize = props.MinimumSize,
		OverrideEnabled = true,
		Closed = close,
		[Children] = scope:Container {
			Size = UDim2.fromScale(1, 1),
			AutomaticSize = Enum.AutomaticSize.None,
			BackgroundColor3 = Theme.Colors.Background,
			BackgroundTransparency = 0,
			[Children] = {
				scope:ScrollingContainer {
					Size = UDim2.new(1, 0, 1, -FOOTER_HEIGHT),
					ScrollBar = true,
					[Children] = {
						scope:Padding { Padding = Theme.WidgetPadding },
						scope:List { Spacing = Theme.ListSpacing },
						props.Content,
					},
				},
				scope:Container {
					Position = UDim2.new(0, 0, 1, -FOOTER_HEIGHT),
					Size = UDim2.new(1, 0, 0, FOOTER_HEIGHT),
					AutomaticSize = Enum.AutomaticSize.None,
					[Children] = {
						scope:Padding { Padding = Theme.WidgetPadding },
						scope:List {
							FillDirection = Enum.FillDirection.Horizontal,
							HorizontalAlignment = Enum.HorizontalAlignment.Right,
							Spacing = Theme.Padding,
						},
						buttons,
					},
				},
			},
		},
	}
	table.insert(scope, widget)

	return close
end
