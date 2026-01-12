/*
  Functionality related to the top bar, often called the statusbar.
 */
const ExtensionUtils = imports.misc.extensionUtils;
const Extension = ExtensionUtils.getCurrentExtension();
const ExtensionModule = Extension.imports.extension;
const Settings = Extension.imports.settings;
const Utils = Extension.imports.utils;
const Tiling = Extension.imports.tiling;
const Navigator = Extension.imports.navigator;
const Scratch = Extension.imports.scratch;
const Easer = Extension.imports.utils.easer;

const { Clutter, St, Graphene, GLib, Meta, Gio, GObject } = imports.gi;
const { panelMenu, popupMenu } = imports.ui;
const Main = imports.ui.main;
const Path = Extension.path;

const workspaceManager = global.workspace_manager;
const display = global.display;

// NOTE: Don't cache panelBox - it can become stale when monitors change
// (especially with Dash to Panel). Use getPanelBox() instead.

/**
 * Check if Dash to Panel is active and managing panels
 */
function isDashToPanelActive() {
    return global.dashToPanel && global.dashToPanel.panels && global.dashToPanel.panels.length > 0;
}

/**
 * Get Dash to Panel's GSettings (handles custom schema location)
 */
function getDashToPanelSettings() {
    const DTP_SCHEMA = 'org.gnome.shell.extensions.dash-to-panel';
    const DTP_UUID = 'dash-to-panel@jderose9.github.com';

    try {
        // Try to get DtP's extension and use its schema dir
        let dtpExtension = Main.extensionManager.lookup(DTP_UUID);
        if (dtpExtension && dtpExtension.dir) {
            let schemaDir = dtpExtension.dir.get_child('schemas');
            if (schemaDir.query_exists(null)) {
                let schemaSource = Gio.SettingsSchemaSource.new_from_directory(
                    schemaDir.get_path(),
                    Gio.SettingsSchemaSource.get_default(),
                    false
                );
                let schema = schemaSource.lookup(DTP_SCHEMA, true);
                if (schema) {
                    return new Gio.Settings({ settings_schema: schema });
                }
            }
        }
        // Fallback: try global.dashToPanel if available
        if (global.dashToPanel && global.dashToPanel.extension) {
            let dtpExt = global.dashToPanel.extension;
            if (dtpExt.getSettings) {
                return dtpExt.getSettings();
            }
        }
    } catch (e) {
        log(`[PaperWM] Error getting DtP settings: ${e.message}`);
    }
    return null;
}

/**
 * Sync Dash to Panel's primary monitor setting with GNOME's primary monitor
 * This ensures extensions appear on the correct monitor when primary changes
 */
function syncDashToPanelPrimary() {
    log('[PaperWM] syncDashToPanelPrimary called');

    if (!isDashToPanelActive()) {
        log('[PaperWM] DtP not active, skipping sync');
        return;
    }

    try {
        let primaryMonitor = Main.layoutManager.primaryMonitor;
        if (!primaryMonitor) {
            log('[PaperWM] No primary monitor');
            return;
        }

        // Find the index of the primary monitor in GNOME's monitor list
        let primaryIndex = Main.layoutManager.monitors.indexOf(primaryMonitor);
        log(`[PaperWM] GNOME primary monitor index: ${primaryIndex}`);
        if (primaryIndex < 0) return;

        // Get Dash to Panel's settings
        let dtpSettings = getDashToPanelSettings();
        if (!dtpSettings) {
            log('[PaperWM] Could not get Dash to Panel settings');
            return;
        }

        let currentDtpPrimary = dtpSettings.get_int('primary-monitor');
        log(`[PaperWM] DtP primary: ${currentDtpPrimary}, GNOME primary: ${primaryIndex}`);

        if (currentDtpPrimary !== primaryIndex) {
            log(`[PaperWM] Syncing Dash to Panel primary: ${currentDtpPrimary} -> ${primaryIndex}`);
            dtpSettings.set_int('primary-monitor', primaryIndex);
        } else {
            log('[PaperWM] DtP primary already matches GNOME');
        }
    } catch (e) {
        log(`[PaperWM] Error syncing Dash to Panel primary: ${e.message}`);
    }
}

/**
 * Sync Dash to Panel's per-monitor settings to ensure all monitors have configs
 * Settings synced: panel-positions, panel-element-positions, panel-sizes
 */
function syncDashToPanelMultiMonitor() {
    log('[PaperWM] syncDashToPanelMultiMonitor called');

    if (!isDashToPanelActive()) {
        return;
    }

    let dtpSettings = getDashToPanelSettings();
    if (!dtpSettings) {
        log('[PaperWM] Could not get DtP settings for multi-monitor sync');
        return;
    }

    // Get all connected monitor indices
    let monitorIndices = Main.layoutManager.monitors.map((m, i) => i.toString());
    log(`[PaperWM] Connected monitors: ${monitorIndices.join(', ')}`);

    // Settings to sync (key -> default value generator)
    const settingsToSync = {
        'panel-positions': (existing) => existing || 'TOP',
        'panel-sizes': (existing) => existing || 36,
        'panel-element-positions': (existing) => existing || [
            {"element":"showAppsButton","visible":true,"position":"stackedTL"},
            {"element":"taskbar","visible":true,"position":"stackedTL"},
            {"element":"leftBox","visible":true,"position":"stackedTL"},
            {"element":"activitiesButton","visible":true,"position":"stackedTL"},
            {"element":"centerBox","visible":true,"position":"centerMonitor"},
            {"element":"dateMenu","visible":true,"position":"centerMonitor"},
            {"element":"rightBox","visible":true,"position":"stackedBR"},
            {"element":"systemMenu","visible":true,"position":"stackedBR"},
            {"element":"desktopButton","visible":false,"position":"stackedBR"}
        ],
    };

    for (let [settingKey, defaultFn] of Object.entries(settingsToSync)) {
        try {
            let rawValue = dtpSettings.get_string(settingKey);
            let config = {};

            // Parse existing config
            try {
                config = JSON.parse(rawValue);
            } catch (e) {
                log(`[PaperWM] Could not parse ${settingKey}, starting fresh`);
            }

            // Find a template from an existing monitor config
            let templateValue = null;
            for (let idx of Object.keys(config)) {
                templateValue = config[idx];
                break;
            }

            // Ensure all monitors have settings
            let modified = false;
            for (let idx of monitorIndices) {
                if (!(idx in config)) {
                    config[idx] = defaultFn(templateValue);
                    modified = true;
                    log(`[PaperWM] Added ${settingKey} for monitor ${idx}`);
                }
            }

            // Write back if modified
            if (modified) {
                let newValue = JSON.stringify(config);
                dtpSettings.set_string(settingKey, newValue);
                log(`[PaperWM] Updated ${settingKey}: ${newValue}`);
            }
        } catch (e) {
            log(`[PaperWM] Error syncing ${settingKey}: ${e.message}`);
        }
    }
}

/**
 * Get the panel for a specific monitor when Dash to Panel is active
 * @param {Meta.Monitor} monitor - The monitor to get the panel for
 * @returns {Object|null} The Dash to Panel panel object or null
 */
function getDashToPanelForMonitor(monitor) {
    if (!isDashToPanelActive() || !monitor) return null;
    return global.dashToPanel.panels.find(p => p.monitor === monitor) || null;
}

/**
 * Get the appropriate panelBox, with Dash to Panel support
 * @param {Meta.Monitor} monitor - Optional monitor for multi-monitor setups
 */
var getPanelBox = function(monitor) {
    // If Dash to Panel is active, try to get its panel for this monitor
    if (isDashToPanelActive()) {
        let dtpPanel = getDashToPanelForMonitor(monitor || Main.layoutManager.primaryMonitor);
        if (dtpPanel && dtpPanel.panelBox) {
            return dtpPanel.panelBox;
        }
    }
    // Fallback to GNOME's default panelBox
    return Main.layoutManager.panelBox;
}

// Exported for backward compatibility - other modules use TopBar.panelBox
// This proxy re-fetches properties on each access (not cached)
// Uses primary monitor's panel by default
var panelBox = {
    get height() { return getPanelBox().height; },
    get width() { return getPanelBox().width; },
    get x() { return getPanelBox().x; },
    get y() { return getPanelBox().y; },
    get scale_y() { return getPanelBox().scale_y; },
    set scale_y(v) { getPanelBox().scale_y = v; },
    show() { getPanelBox().show(); },
    hide() { getPanelBox().hide(); },
};

// From https://developer.gnome.org/hig-book/unstable/design-color.html.en
let colors = [
    '#9DB8D2', '#7590AE', '#4B6983', '#314E6C',
    '#EAE8E3', '#BAB5AB', '#807D74', '#565248',
    '#C5D2C8', '#83A67F', '#5D7555', '#445632',
    '#E0B6AF', '#C1665A', '#884631', '#663822',
    '#ADA7C8', '#887FA3', '#625B81', '#494066',
    '#EFE0CD', '#E0C39E', '#B39169', '#826647',
    '#DF421E', '#990000', '#EED680', '#D1940C',
    '#46A046', '#267726', '#ffffff', '#000000',
];

function createButton(icon_name, accessible_name) {
    return new St.Button({
        reactive: true,
        can_focus: true,
        track_hover: true,
        accessible_name,
        style_class: 'button workspace-icon-button',
        child: new St.Icon({ icon_name }),
    });
}

function popupMenuEntryHelper(text) {
    this.label = new St.Entry({
        text,
        // While not a search entry, this looks much better
        style_class: 'search-entry',
        name: 'workspace-name-entry',
        track_hover: true,
        reactive: true,
        can_focus: true,
    });

    this.label.set_style(`
      width: 232px;
    `);

    this.prevIcon = createButton('go-previous-symbolic', 'previous workspace setting');
    this.nextIcon = createButton('go-next-symbolic', 'next workspace setting');

    this.nextIcon.connect('clicked', () => {
        let space = Tiling.cycleWorkspaceSettings(-1);
        this.label.text = space.name;
        this.nextIcon.grab_key_focus();
    });
    this.prevIcon.connect('clicked', () => {
        let space = Tiling.cycleWorkspaceSettings(1);
        this.label.text = space.name;
        this.prevIcon.grab_key_focus();
    });

    this.actor.add_actor(this.prevIcon);
    this.actor.add_actor(this.label);
    this.actor.add_actor(this.nextIcon);
    this.actor.label_actor = this.label;
    this.label.clutter_text.connect('activate', this.emit.bind(this, 'activate'));
}

// registerClass, breaking our somewhat lame registerClass polyfill.
var PopupMenuEntry = GObject.registerClass(
    class PopupMenuEntry extends popupMenu.PopupBaseMenuItem {
        _init(text) {
            super._init({
                activate: false,
                reactive: true,
                hover: false,
                can_focus: false,
            });

            popupMenuEntryHelper.call(this, text);
        }

        activate(event) {
            this.label.grab_key_focus();
        }

        _onKeyFocusIn(actor) {
            this.activate();
        }
    });

class Color {
    constructor(color, container) {
        this.container = container;
        this.color = color;
        this.actor = new St.Button();
        let icon = new St.Widget();
        this.actor.add_actor(icon);
        icon.set_style(`background: ${color}`);
        icon.set_size(20, 20);
        icon.set_position(4, 4);
        this.actor.set_size(24, 24);

        this.actor.connect('clicked', this.clicked.bind(this));
    }

    clicked() {
        this.container.entry.actor.text = this.color;
        this.container.clicked();
    }
}

class ColorEntry {
    constructor(startColor) {
        this.actor = new St.BoxLayout({ vertical: true });

        let flowbox = new St.Widget();
        let flowLayout = new Clutter.FlowLayout();
        let flow = new St.Widget();
        flowbox.add_actor(flow);
        flow.layout_manager = flowLayout;
        flow.width = 24 * 16;
        for (let c of colors) {
            flow.add_actor(new Color(c, this).actor);
        }

        this.entry = new PopupMenuEntry(startColor, 'Set color');
        this.entry.actor.clutter_text.connect(
            'text-changed', () => {
                let color = this.entry.actor.text;
                this.entry.actor.set_style(`color: ${color}; `);
            });

        this.entry.button.connect('clicked', this.clicked.bind(this));

        this.actor.add_actor(this.entry.actor);
        this.actor.add_actor(flowbox);
    }

    clicked() {
        let space = Tiling.spaces.activeSpace;
        let color = this.entry.actor.text;
        space.settings.set_string('color', color);
    }
}

/**
 * FocusMode icon class.
 */
var FocusIcon = GObject.registerClass(
    class FocusIcon extends St.Icon {
        _init(properties = {}, tooltip_parent, tooltip_x_point = 0) {
            super._init(properties);
            this.reactive = true;

            // allow custom x position for tooltip
            this.tooltip_parent = tooltip_parent ?? this;
            this.tooltip_x_point = tooltip_x_point;

            // read in focus icons from resources folder
            this.gIconDefault = Gio.icon_new_for_string(`${Path}/resources/focus-mode-default-symbolic.svg`);
            this.gIconCenter = Gio.icon_new_for_string(`${Path}/resources/focus-mode-center-symbolic.svg`);

            this._initToolTip();
            this.setMode();

            this.connect('button-press-event', () => {
                if (this.clickFunction) {
                    this.clickFunction();
                }
            });
        }

        /**
         * Sets a function to be executed on click.
         * @param {Function} clickFunction
         * @returns
         */
        setClickFunction(clickFunction) {
            this.clickFunction = clickFunction;
            return this;
        }

        _initToolTip() {
            const tt = new St.Label({ style_class: 'focus-button-tooltip' });
            tt.hide();
            global.stage.add_child(tt);
            this.tooltip_parent.connect('enter-event', icon => {
                this._updateTooltipPosition(this.tooltip_x_point);
                this._updateTooltipText();
                tt.show();
            });
            this.tooltip_parent.connect('leave-event', (icon, event) => {
                if (!this.has_pointer) {
                    tt.hide();
                }
            });
            this.tooltip = tt;
        }

        /**
         * Updates tooltip position relative to this button.
         */
        _updateTooltipPosition(xpoint = 0) {
            let point = this.apply_transform_to_point(
                new Graphene.Point3D({ x: xpoint, y: 0 }));
            this.tooltip.set_position(Math.max(0, point.x - 62), point.y + 34);
        }

        _updateTooltipText() {
            const markup = (color, mode) => {
                this.tooltip.clutter_text
                    .set_markup(
                        `    <i>Window focus mode</i>
Current mode: <span foreground="${color}"><b>${mode}</b></span>`);
            };
            if (this.mode === Tiling.FocusModes.DEFAULT) {
                markup('#6be67b', 'DEFAULT');
            }
            else if (this.mode === Tiling.FocusModes.CENTER) {
                markup('#6be6cb', 'CENTER');
            } else {
                this.tooltip.set_text('');
            }
        }

        /**
         * Set the mode that this icon will display.
         * @param {Tiling.FocusModes} mode
         */
        setMode(mode) {
            mode = mode ?? Tiling.FocusModes.DEFAULT;
            this.mode = mode;
            if (mode === Tiling.FocusModes.DEFAULT) {
                this.gicon = this.gIconDefault;
            }
            else if (mode === Tiling.FocusModes.CENTER) {
                this.gicon = this.gIconCenter;
            }
            this._updateTooltipText();
            return this;
        }

        /**
         * Sets visibility of icon.
         * @param {boolean} visible
         */
        setVisible(visible = true) {
            this.visible = visible;
            return this;
        }
    }
);

var FocusButton = GObject.registerClass(
    class FocusButton extends panelMenu.Button {
        _init() {
            super._init(0.0, 'FocusMode');

            this._icon = new FocusIcon({
                style_class: 'system-status-icon focus-mode-button',
            }, this, -10);

            this.setFocusMode();
            this.add_child(this._icon);
            this.connect('event', this._onClicked.bind(this));
        }

        /**
         * Sets the focus mode with this button.
         * @param {*} mode
         */
        setFocusMode(mode) {
            mode = mode ?? Tiling.FocusModes.DEFAULT;
            this.focusMode = mode;
            this._icon.setMode(mode);
            return this;
        }

        _onClicked(actor, event) {
            if (Tiling.inPreview != Tiling.PreviewMode.NONE || Main.overview.visible) {
                return Clutter.EVENT_PROPAGATE;
            }

            if (event.type() !== Clutter.EventType.TOUCH_BEGIN &&
                event.type() !== Clutter.EventType.BUTTON_PRESS) {
                return Clutter.EVENT_PROPAGATE;
            }

            Tiling.switchToNextFocusMode();
            return Clutter.EVENT_PROPAGATE;
        }
    }
);

var WorkspaceMenu = GObject.registerClass(
    class WorkspaceMenu extends panelMenu.Button {
        _init() {
            super._init(0.5, 'Workspace', false);

            this.name = 'workspace-button';

            let scale = display.get_monitor_scale(Main.layoutManager.primaryIndex);
            this.label = new St.Label({
                y_align: Clutter.ActorAlign.CENTER,
                // Avoid moving the menu on short names
                // TODO: update on scale changes
                min_width: 60 * scale,
            });

            this.setName(Meta.prefs_get_workspace_name(workspaceManager.get_active_workspace_index()));

            this.add_actor(this.label);

            this.signals = new Utils.Signals();
            this.signals.connect(global.window_manager,
                'switch-workspace',
                this.workspaceSwitched.bind(this));

            this.menu.addMenuItem(new popupMenu.PopupSeparatorMenuItem(_('Workspace Settings')));

            this.entry = new PopupMenuEntry(this.label.text);
            this.menu.addMenuItem(this.entry);
            let changed = () => {
                let name = this.entry.label.text;
                let space = Tiling.spaces.activeSpace;
                space.settings.set_string('name', name);
                this.setName(name);
            };
            this.signals.connect(this.entry.label.clutter_text, 'text-changed',
                changed);

            // this._zenItem = new popupMenu.PopupSwitchMenuItem('Hide top bar', false);
            // this.menu.addMenuItem(this._zenItem);
            // this._zenItem.connect('toggled', item => {
            //     Tiling.spaces.selectedSpace.settings.set_boolean('show-top-bar', !item.state);
            // });

            this.menu.addMenuItem(new popupMenu.PopupSeparatorMenuItem());

            this._prefItem = new popupMenu.PopupImageMenuItem('Workspace preference', 'preferences-system-symbolic');
            this.menu.addMenuItem(this._prefItem);

            // this.prefsIcon = createButton('preferences-system-symbolic', 'workspace preference');
            // this.prevIcon = createButton('go-previous-symbolic', 'previous workspace setting');
            // this.nextIcon = createButton('go-next-symbolic', 'next workspace setting');

            this._prefItem.connect('activate', () => {
                this.menu.close(true);
                let wi = workspaceManager.get_active_workspace_index();
                let temp_file = Gio.File.new_for_path(GLib.get_tmp_dir()).get_child('paperwm.workspace');
                temp_file.replace_contents(wi.toString(), null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                ExtensionUtils.openPrefs();
            });

            // this.iconBox = new St.BoxLayout();
            // this.menu.box.add(this.iconBox);

            // this.iconBox.add(this.prefsIcon, { expand: true, x_fill: false });

            // this.entry.actor.width = this.colors.actor.width;
            // this.colors.entry.actor.width = this.colors.actor.width;
            this.state = "NORMAL";
        }

        _finishWorkspaceSelect() {
            this.state = "NORMAL";
            this._enterbox.destroy();
            delete this.selected;
            delete this._enterbox;
            delete this._navigator;
        }

        _onEvent(actor, event) {
            if (!this.menu) {
                console.warn("?? no menu ??");
                Utils.print_stacktrace();
                return Clutter.EVENT_PROPAGATE;
            }

            if (this.state === "MENU" && !this.menu.isOpen) {
                this.state = "NORMAL";
            }

            let type = event.type();

            if (type == Clutter.EventType.TOUCH_END ||
                type == Clutter.EventType.BUTTON_RELEASE) {
                if (Navigator.navigating) {
                    Navigator.getNavigator().finish();
                } else {
                    if (this.menu.isOpen) {
                        this.menu.toggle();
                    } else if (event.get_button() === Clutter.BUTTON_SECONDARY) {
                        this.menu.toggle();
                    } else {
                        Main.overview.toggle();
                    }
                    this.state = this.menu.isOpen ? "MENU" : "NORMAL";
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (Main.overview.visible) {
                return Clutter.EVENT_PROPAGATE;
            }

            if (["NORMAL", "SCROLL"].includes(this.state) &&
                type === Clutter.EventType.SCROLL) {
                if (!this._navigator) {
                    this.state = 'SCROLL';
                    this._navigator = Navigator.getNavigator();
                    Tiling.spaces.initWorkspaceStack();
                    this._enterbox = new Clutter.Actor({ reactive: true });
                    Main.uiGroup.add_actor(this._enterbox);
                    this._enterbox.set_position(panelBox.x, panelBox.y + panelBox.height + 20);
                    this._enterbox.set_size(global.screen_width, global.screen_height);
                    Main.layoutManager.trackChrome(this._enterbox);

                    this._navigator.connect('destroy', this._finishWorkspaceSelect.bind(this));

                    let id = this._enterbox.connect('enter-event', () => {
                        this._navigator.finish();
                    });
                }

                let device = event.get_source_device();
                // console.debug(`source: ${device.get_device_type()}`);
                let direction = event.get_scroll_direction();
                if (direction === Clutter.ScrollDirection.SMOOTH &&
                    device.get_device_type() !== Clutter.InputDeviceType.POINTER_DEVICE) {
                    this.state = 'SMOOTH';
                }

                if (direction === Clutter.ScrollDirection.DOWN) {
                    Tiling.spaces.selectStackSpace(Meta.MotionDirection.DOWN);
                }
                if (direction === Clutter.ScrollDirection.UP) {
                    Tiling.spaces.selectStackSpace(Meta.MotionDirection.UP);
                }
            }

            if (this.state === 'SMOOTH' && type === Clutter.EventType.SCROLL &&
                event.get_scroll_direction() === Clutter.ScrollDirection.SMOOTH) {
                let spaces = Tiling.spaces;
                let active = spaces.activeSpace;

                let [dx, dy] = event.get_scroll_delta();
                dy *= active.height * 0.05;
                let t = event.get_time();
                let v = -dy / (this.time - t);
                // console.debug(`v ${v}, dy: ${dy}`);

                let firstEvent = false;
                if (!this.selected) {
                    firstEvent = true;
                    this.selected = spaces.selectedSpace;
                }
                let mode = Clutter.AnimationMode.EASE_IN_OUT_QUAD;
                const StackPositions = Tiling.StackPositions;
                const upEdge = 0.385 * active.height;
                const downEdge = 0.60 * active.height;
                if (dy > 0 &&
                    this.selected !== active &&
                    ((this.selected.actor.y > upEdge &&
                        this.selected.actor.y - dy < upEdge)                        ||
                        (this.selected.actor.y - dy < StackPositions.up * active.height))
                ) {
                    dy = 0;
                    v = 0.1;
                    spaces.selectStackSpace(Meta.MotionDirection.UP, false, mode);
                    this.selected = spaces.selectedSpace;
                    Easer.removeEase(this.selected.actor);
                    Easer.addEase(this.selected.actor,
                        { scale_x: 0.9, scale_y: 0.9, time: Settings.prefs.animation_time, mode });
                } else if (dy < 0 &&
                    ((this.selected.actor.y < downEdge &&
                        this.selected.actor.y - dy > downEdge)                        ||
                        (this.selected.actor.y - dy > StackPositions.down * active.height))
                ) {
                    dy = 0;
                    v = 0.1;
                    spaces.selectStackSpace(Meta.MotionDirection.DOWN, false, mode);
                    this.selected = spaces.selectedSpace;
                    Easer.removeEase(this.selected.actor);
                    Easer.addEase(this.selected.actor,
                        { scale_x: 0.9, scale_y: 0.9, time: Settings.prefs.animation_time, mode });
                }

                this.selected.actor.y -= dy;
                if (this.selected === active) {
                    let scale = 0.90;
                    let s = 1 - (1 - scale) * (this.selected.actor.y / (0.1 * this.selected.height));
                    s = Math.max(s, scale);
                    Easer.removeEase(this.selected.actor);
                    this.selected.actor.set_scale(s, s);
                }

                if (v === 0 && !firstEvent) {
                    // console.debug(`finish: ${this.velocity}`);
                    let test;
                    if (this.velocity > 0)
                        test = () => this.velocity > 0;
                    else
                        test = () => this.velocity < 0;

                    let y = this.selected.actor.y;
                    let friction = 0.5;
                    while (test()) {
                        let dy = this.velocity * 16;
                        y -= dy;
                        // console.debug(`calc target: ${dy} ${y} ${this.velocity}`);
                        if (this.velocity > 0)
                            this.velocity -= friction;
                        else
                            this.velocity += friction;
                    }
                    // console.debug(`zero: ${y/this.selected.height}`);

                    if (this.selected === active && y <= 0.1 * this.selected.height) {
                        this._navigator.finish();
                        return;
                    } else if (y > downEdge) {
                        spaces.selectStackSpace(Meta.MotionDirection.DOWN, false, mode);
                        this.selected = spaces.selectedSpace;
                    } else {
                        spaces.selectStackSpace(Meta.MotionDirection.DOWN);
                        spaces.selectStackSpace(Meta.MotionDirection.UP);
                    }
                } else {
                    this.time = t;
                    this.velocity = v;
                }
            }

            return Clutter.EVENT_PROPAGATE;
        }

        vfunc_event(event) {
            this._onEvent(null, event);
        }

        // WorkspaceMenu.prototype._onOpenStateChanged = function
        _onOpenStateChanged(menu, open) {
            if (!open)
                return;

            let space = Tiling.spaces.activeSpace;
            this.entry.label.text = space.name;
            GLib.idle_add(GLib.PRIORITY_DEFAULT, this.entry.activate.bind(this.entry));

            // this._zenItem._switch.setToggleState(!space.showTopBar);
        }

        workspaceSwitched(wm, fromIndex, toIndex) {
            updateWorkspaceIndicator(toIndex);
        }

        destroy() {
            this.signals.destroy();
            this.signals = null;
            super.destroy();
        }

        setName(name) {
            if (Settings.prefs.use_workspace_name)
                this.label.text = name;
            else
                this.label.text = orginalActivitiesText;
        }
    });

var menu, focusButton; // exported
let orginalActivitiesText, screenSignals, signals, gsettings;
function enable () {
    gsettings = ExtensionUtils.getSettings();
    let label = Main.panel.statusArea.activities.first_child;
    orginalActivitiesText = label.text;
    screenSignals = [];
    signals = new Utils.Signals();

    Main.panel.statusArea.activities.hide();

    menu = new WorkspaceMenu();
    focusButton = new FocusButton();

    Main.panel.addToStatusArea('WorkspaceMenu', menu, 0, 'left');
    Main.panel.addToStatusArea('FocusButton', focusButton, 1, 'left');

    Tiling.spaces.forEach(s => {
        s.workspaceLabel.clutter_text.set_font_description(menu.label.clutter_text.font_description);
    });
    fixWorkspaceIndicator();
    fixFocusModeIcon();
    fixStyle();

    screenSignals.push(
        workspaceManager.connect_after('workspace-switched',
            (workspaceManager, from, to) => updateWorkspaceIndicator(to)));

    signals.connect(Main.overview, 'showing', fixTopBar);
    signals.connect(Main.overview, 'hidden', () => {
        if (Tiling.spaces?.selectedSpace?.showTopBar)
            return;
        fixTopBar();
    });

    signals.connect(gsettings, 'changed::disable-topbar-styling', (settings, key) => {
        const status = Settings.prefs.disable_topbar_styling ? 'DISABLED' : 'ENABLED';
        ExtensionModule.notify(
            `PaperWM: TopBar styling has been ${status}`,
            `A restart of Gnome is required! (e.g. logout then login again)`);
    });

    signals.connect(gsettings, 'changed::show-window-position-bar', (settings, key) => {
        const spaces = Tiling.spaces;
        spaces.setSpaceTopbarElementsVisible();
        spaces.forEach(s => s.layout(false));
        spaces.showWindowPositionBarChanged();
    });

    signals.connect(gsettings, 'changed::show-workspace-indicator', (settings, key) => {
        fixWorkspaceIndicator();
    });

    signals.connect(gsettings, 'changed::show-focus-mode-icon', (settings, key) => {
        fixFocusModeIcon();
    });

    // Handle monitor configuration changes (e.g., primary monitor switch)
    // Critical for multi-monitor setups and Dash to Panel compatibility
    signals.connect(Main.layoutManager, 'monitors-changed', () => {
        log('[PaperWM] monitors-changed signal received');
        // Sync Dash to Panel settings for all monitors
        syncDashToPanelPrimary();
        syncDashToPanelMultiMonitor();
        fixTopBar();
    });

    // Also sync on startup
    syncDashToPanelPrimary();
    syncDashToPanelMultiMonitor();

    signals.connect(getPanelBox(), 'show', () => {
        fixTopBar();
    });
    signals.connect(getPanelBox(), 'hide', () => {
        fixTopBar();
    });
    /**
     * Set clear-style when hiding overview.
     */
    signals.connect(Main.overview, 'hiding', () => {
        fixStyle();
    });
}

function disable() {
    signals.destroy();
    signals = null;
    focusButton.destroy();
    focusButton = null;
    menu.destroy();
    menu = null;
    Main.panel.statusArea.activities.show();
    // remove PaperWM style classes names for Main.panel
    removeStyles();

    screenSignals.forEach(id => workspaceManager.disconnect(id));
    screenSignals = [];

    // Reset all panels (Dash to Panel aware)
    if (isDashToPanelActive()) {
        global.dashToPanel.panels.forEach(p => {
            if (p.panelBox) {
                p.panelBox.scale_y = 1;
                p.panelBox.show();
            }
        });
    } else {
        Main.layoutManager.panelBox.scale_y = 1;
    }
    gsettings = null;
}

function panelMonitor() {
    return Main.layoutManager.primaryMonitor;
}

function setNoBackgroundStyle() {
    if (Settings.prefs.disable_topbar_styling) {
        return;
    }
    removeStyles();
    Main.panel.add_style_class_name('background-clear');
}

function setTransparentStyle() {
    if (Settings.prefs.disable_topbar_styling) {
        return;
    }
    removeStyles();
    Main.panel.add_style_class_name('topbar-transparent-background');
}

function removeStyles() {
    ['background-clear', 'topbar-transparent-background'].forEach(s => {
        Main.panel.remove_style_class_name(s);
    });
}

/**
 * Applies correct style based on whether we use the windowPositionBar or not.
 */
function fixStyle() {
    Settings.prefs.show_window_position_bar ? setNoBackgroundStyle() : setTransparentStyle();
}

function fixTopBar() {
    let monitor = panelMonitor();
    let space = Tiling?.spaces?.monitors?.get(monitor) ?? false;
    if (!space)
        return;

    // Get the correct panelBox for this monitor (Dash to Panel aware)
    let pb = getPanelBox(monitor);

    let normal = !Main.overview.visible && !Tiling.inPreview;
    // selected is current (tiled) selected window (can be different to focused window)
    let selected = space.selectedWindow;
    let focused = display.focus_window;
    let focusIsFloatOrScratch = focused && (space.isFloating(focused) || Scratch.isScratchWindow(focused));
    // check if is currently fullscreened (check focused-floating, focused-scratch, and selected/tiled window)
    let fullscreen = focusIsFloatOrScratch ? focused.fullscreen : selected && selected.fullscreen;

    if (normal && !space.showTopBar) {
        pb.scale_y = 0; // Update the workarea to support hide top bar
        pb.hide();
    }
    else if (normal && fullscreen) {
        pb.hide();
    }
    else {
        pb.scale_y = 1;
        pb.show();
    }
}

function fixWorkspaceIndicator() {
    Settings.prefs.show_workspace_indicator ? menu.show() : menu.hide();
    Tiling.spaces.forEach(s => s.showWorkspaceIndicator());
}

function fixFocusModeIcon() {
    Settings.prefs.show_focus_mode_icon ? focusButton.show() : focusButton.hide();
    Tiling.spaces.forEach(s => s.showFocusModeIcon());
}

/**
   Override the activities label with the workspace name.
   let workspaceIndex = 0
*/
function updateWorkspaceIndicator(index) {
    let spaces = Tiling.spaces;
    let space = spaces?.spaceOf(workspaceManager.get_workspace_by_index(index));
    if (space && space.monitor === panelMonitor()) {
        setWorkspaceName(space.name);

        // also update focus mode
        focusButton.setFocusMode(space.focusMode);
    }
}

/**
 * Refreshes topbar workspace indicator.
 */
function refreshWorkspaceIndicator() {
    let panelSpace = Tiling.spaces.monitors.get(panelMonitor());
    updateWorkspaceIndicator(panelSpace.index);
}

function setWorkspaceName (name) {
    menu && menu.setName(name);
}
