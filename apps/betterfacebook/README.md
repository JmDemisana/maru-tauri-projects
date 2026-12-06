# BetterFacebook 1.0.3

A clean, lightweight, multi-account **Facebook & Messenger** desktop client for Windows built with Tauri v2 and WebView2.

## What's New in 1.0.3

- **Single-Post & Notification Permalink Layout Fix**: Removed the forced 2-column grid splitter on single-post and photo permalink pages so posts opened from Notifications keep Facebook's native centered card layout, full-bleed photo framing, and intact author/comment structure (while keeping the widened, flat-scroll `/notifications` page intact).

## Also Included Since 1.0.1

- **UI Consistency & Light Mode Polish**: Unified Light and Dark design tokens across the left rail, Menu sheet, loading covers, and injected overlays (`Done`, `Switch Account`, `Remove`, `Log Out`, active Masonry segment pill, toasts, auth switcher, and the E2EE helper bar), single visual indicator per shell control, matched Messenger icon stroke weight, zero white sidebar flash on startup with persisted theme sync, and theme-aware CSS context menu and viewer close controls.
- **Native Windows Notifications & Cleaner Non-Messenger Pages**: Routes alerts through native WebView2 Windows notifications while hiding duplicate in-page toast cards and non-Messenger floating chat docks/popups.
- **Profile, Group & Friends Layout Fixes**: Snaps floating Group and Profile sub-headers to the top, clamps sticky Profile side columns and stuck side cards into the top gap, and clean-loads `/friends*` routes so the Friends sidebar always hydrates reliably.

## Core Highlights

- **iPad-Inspired Native Sidebar & Adaptive Theme**: Permanent `204px` navigation rail (`Home`, `Messenger`, `Notifications`, `Friends`, `Video`, `Groups`, `Marketplace`, `Post`, and profile `Menu`) with live unread counters and automatic Meta Dark / Light theme synchronization.
- **1 / 2 / 3 Column Gap-Filling Masonry Feed**: Instant multi-column Home Feed layout with scroll-virtualization height-locking, boosted sentinel lookahead, synchronous scroll anchoring, and aligned Stories tray.
- **Unblocked End-to-End Encrypted Messenger**: Full support for encrypted personal chats and Facebook's 6-digit Secure Storage PIN persistence, native WebView2 Client Hints parity, pinned origin stability, and cache-only **Repair Encrypted Chats** recovery.
- **4-Layer Ad & Clutter Filtering**: Blocks Sponsored posts, Right Rail promos, Reels trays, Friend Request notifications, People You May Know, and unfollowed Suggested Pages/Groups while keeping friend-shared posts intact.
- **Isolated Multi-Account Switching**: Separate `WEBVIEW2_USER_DATA_FOLDER` session per account slot with smooth in-window switching, real Facebook account names, drag-and-drop uploads, native media downloads, external link unwrapping, scoped video autoplay blocking, and Windows single-instance activation.

## Installers

- **Windows x64 NSIS Setup**: `BetterFacebook_1.0.3_x64-setup.exe` (recommended)
- **Windows x64 MSI**: `BetterFacebook_1.0.3_x64_en-US.msi`
