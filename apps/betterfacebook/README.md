# BetterFacebook 1.0.4

A clean, lightweight, multi-account **Facebook & Messenger** desktop client for Windows built with Tauri v2 and WebView2.

## What's New in 1.0.4

- **Windowed & Split-Screen Support**: Lowered minimum window size to `520x480` (default `1240x780`) for clean half-monitor Windows Snap across 100%, 125%, and 150% DPI scaling. Raised Home Masonry breakpoints (`880px` for 2 columns, `1300px` for 3 columns) with synced startup cover thresholds, kept `/notifications` flat-scrollable down to `320px`, added debounced resize re-sync for Profile/Group sticky layouts and Messenger panes, and made the E2EE helper bar and media viewer margins responsive.
- **Collapsible Sidebar (`64px` Compact Icon Rail)**: Automatically collapses below `1020px` width to give split-screen Facebook `+140px` more room, and can be toggled manually anytime via the rail **Collapse / Expand** button, `Ctrl+B`, or **Compact Sidebar** in Settings. Includes compact corner unread badges, tooltips, and quick Menu search.
- **Built-in In-App Updater**: Quietly checks `betterfacebook-latest/update.json` on launch (plus manual checks in **Settings & Preferences -> App Updates** and the system tray), shows a subtle update indicator and banner when a newer release is available, verifies the installer's SHA-256 checksum in Rust, flushes WebView2 cleanly to preserve Messenger E2EE storage, runs the silent update, and relaunches automatically.

## Also Included Since 1.0.1

- **Single-Post & Notification Permalink Fix**: Restored Facebook's native centered single-post card layout when opening posts or photos from Notifications.
- **UI Consistency & Light Mode Polish**: Unified Light and Dark tokens across the shell, loading covers, and injected overlays, single visual indicator per control, matched Messenger icon stroke weight, zero white sidebar flash on startup, and theme-aware CSS context menu and viewer close controls.
- **Native Windows Notifications & Layout Fixes**: Routes alerts through native WebView2 notifications while hiding duplicate in-page toast cards and non-Messenger floating chats, plus Group/Profile sticky header fixes and clean `/friends*` route loading.

## Core Highlights

- **iPad-Inspired Native Sidebar & Adaptive Theme**: Collapsible `204px` / `64px` navigation rail (`Home`, `Messenger`, `Notifications`, `Friends`, `Video`, `Groups`, `Marketplace`, `Post`, and profile `Menu`) with live unread counters and automatic Meta Dark / Light theme synchronization.
- **1 / 2 / 3 Column Gap-Filling Masonry Feed**: Instant multi-column Home Feed layout with scroll-virtualization height-locking, boosted sentinel lookahead, synchronous scroll anchoring, and aligned Stories tray.
- **Unblocked End-to-End Encrypted Messenger**: Full support for encrypted personal chats and Facebook's 6-digit Secure Storage PIN persistence, native WebView2 Client Hints parity, pinned origin stability, and cache-only **Repair Encrypted Chats** recovery.
- **4-Layer Ad & Clutter Filtering**: Blocks Sponsored posts, Right Rail promos, Reels trays, Friend Request notifications, People You May Know, and unfollowed Suggested Pages/Groups while keeping friend-shared posts intact.
- **Isolated Multi-Account Switching**: Separate `WEBVIEW2_USER_DATA_FOLDER` session per account slot with smooth in-window switching, real Facebook account names, drag-and-drop uploads, native media downloads, external link unwrapping, scoped video autoplay blocking, and Windows single-instance activation.

## Installers

- **Windows x64 NSIS Setup**: `BetterFacebook_1.0.4_x64-setup.exe` (recommended)
- **Windows x64 MSI**: `BetterFacebook_1.0.4_x64_en-US.msi`
