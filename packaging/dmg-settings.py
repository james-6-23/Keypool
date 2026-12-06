# dmgbuild configuration for Keypool's Retina macOS DMG installer.
# Generates a native Finder `.DS_Store` headlessly (no Finder / AppleScript),
# so local builds and GitHub Actions CI produce the exact same polished layout.

import os

app_path = defines.get(
    "app", "target/universal-apple-darwin/release/bundle/macos/Keypool.app"
)
readme_path = defines.get("readme", "packaging/安装说明.txt")
background_path = defines.get("background", "packaging/dmg-background.tiff")
icon_path = defines.get("icon", "src-tauri/icons/icon.icns")

format = "UDZO"
size = None

files = [
    app_path,
    readme_path,
]
symlinks = {
    "Applications": "/Applications",
}

icon = icon_path
background = background_path

# Hide all Finder chrome so the 660x440 Retina canvas fills the window cleanly.
show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False
sidebar_width = 0

# Finder's outer WindowBounds includes the ~28pt titlebar on top of the 660x440 content area.
window_rect = ((220, 140), (660, 468))
default_view = "icon-view"
show_icon_preview = False
include_icon_view_settings = True
include_list_view_settings = False

arrange_by = None
grid_offset = (0, 0)
grid_spacing = 100
scroll_position = (0, 0)
label_pos = "bottom"
text_size = 13
icon_size = 84

# Pixel-exact icon centers aligned to `scripts/render-dmg-bg.swift` pedestals:
#   - Left pedestal:   x=98..262  (center 180), y=102..266
#   - Right pedestal:  x=398..562 (center 480), y=102..266
#   - Bottom card:     x=98..262  (center 180), y=290..412
icon_locations = {
    os.path.basename(app_path): (180, 170),
    "Applications": (480, 170),
    os.path.basename(readme_path): (180, 340),
}
