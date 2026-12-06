# BetterFacebook 1.0.2

A clean, lightweight, multi-account **Facebook & Messenger** desktop client for Windows built with Tauri v2 and WebView2.

## What's New in 1.0.2

- **UI Consistency & Light Mode Polish**: Unified Light and Dark design tokens across the left rail, Menu sheet, loading covers, and injected overlays (`Done`, `Switch Account`, `Remove`, `Log Out`, active Masonry segment pill, toasts, auth switcher, and the E2EE helper bar). Added consistent focus-visible and disabled states, single visual indicator per shell control, matched Messenger icon stroke weight, zero white sidebar flash on startup with persisted theme sync, and theme-aware CSS context menu and viewer close controls.
- **Native Windows Notifications**: Routes Facebook and Messenger alerts through native WebView2 Windows notifications while hiding duplicate in-page bottom-left notification toast cards.
- **Cleaner Non-Messenger Pages**: Keeps Messenger inside the Messenger tab by hiding floating chat docks, chat heads, and mini chat popups elsewhere on Facebook.
- **Profile, Group & Friends Layout Fixes**: Snaps floating Group and Profile sub-headers cleanly to the top, clamps sticky Profile side columns and stuck side cards into the top gap, and clean-loads `/friends*` routes so the Friends sidebar always hydrates reliably.

## Core Highlights

- **iPad-Inspired Native Sidebar & Adaptive Theme**: Permanent `204px` navigation rail (`Home`, `Messenger`, `Notifications`, `Friends`, `Video`, `Groups`, `Marketplace`, `Post`, and profile `Menu`) with live unread counters and automatic Meta Dark / Light theme synchronization.
- **1 / 2 / 3 Column Gap-Filling Masonry Feed**: Instant multi-column Home Feed layout with scroll-virtualization height-locking, boosted sentinel lookahead, synchronous scroll anchoring, and aligned Stories tray.
- **Unblocked End-to-End Encrypted Messenger**: Full support for encrypted personal chats and Facebook's 6-digit Secure Storage PIN persistence, native WebView2 Client Hints parity, pinned origin stability, and cache-only **Repair Encrypted Chats** recovery.
- **4-Layer Ad & Clutter Filtering**: Blocks Sponsored posts, Right Rail promos, Reels trays, Friend Request notifications, People You May Know, and unfollowed Suggested Pages/Groups while keeping friend-shared posts intact.
- **Isolated Multi-Account Switching**: Separate `WEBVIEW2_USER_DATA_FOLDER` session per account slot with smooth in-window switching, real Facebook account names, drag-and-drop uploads, native media downloads, external link unwrapping, scoped video autoplay blocking, and Windows single-instance activation.

## Installers

- **Windows x64 NSIS Setup**: `BetterFacebook_1.0.2_x64-setup.exe` (recommended)
- **Windows x64 MSI**: `BetterFacebook_1.0.2_x64_en-US.msi`
