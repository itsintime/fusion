import Cocoa
import WebKit

private let collapsedPanelWidth: CGFloat = 44
private let dockTabWidth: CGFloat = 40
private let drawerGap: CGFloat = 8
private let drawerWidth: CGFloat = 454
private let expandedPanelWidth: CGFloat = 506
private let hoverCollapseDelay: TimeInterval = 0.28
private let drawerFadeOutDuration: TimeInterval = 0.20
private let shrinkAfterCollapseDelay: TimeInterval = 0.22
private let hoverPollInterval: TimeInterval = 0.06
private let retryLoadInterval: TimeInterval = 2.0

private let sideDefaultsKey = "fusion.hud.side"

final class HudPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

final class FirstMouseWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class HudContentView: NSView {
    var onMouseEntered: (() -> Void)?
    private var trackingArea: NSTrackingArea?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = trackingArea {
            removeTrackingArea(existing)
        }
        let options: NSTrackingArea.Options = [
            .mouseEnteredAndExited,
            .activeAlways,
            .inVisibleRect,
        ]
        let area = NSTrackingArea(rect: bounds, options: options, owner: self, userInfo: nil)
        addTrackingArea(area)
        trackingArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        onMouseEntered?()
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private var baseHubUrlString: String
    private var explicitSideOverride: String?
    private var dockSide: String = "right"
    private var glassStyle: String = "obsidian"
    private var isPinned: Bool = false
    private var isExpanded: Bool = false
    private var dockHeight: CGFloat = 180
    private var drawerHeight: CGFloat = 520
    private var pendingCount: Int = 0

    private var panel: HudPanel!
    private var contentView: HudContentView!
    private var dockBlurView: NSVisualEffectView!
    private var drawerBlurView: NSVisualEffectView!
    private var webView: FirstMouseWebView!
    private var statusItem: NSStatusItem!

    private var toggleExpandItem: NSMenuItem!
    private var pinMenuItem: NSMenuItem!
    private var rightSideItem: NSMenuItem!
    private var leftSideItem: NSMenuItem!

    private var hoverMonitorTimer: Timer?
    private var outsideSince: Date?
    private var shrinkWorkItem: DispatchWorkItem?
    private var retryWorkItem: DispatchWorkItem?
    private var webLoaded: Bool = false

    init(hubUrl: String, sideOverride: String?) {
        let trimmed = hubUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        self.baseHubUrlString = trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
        self.explicitSideOverride = sideOverride
        super.init()

        if let s = sideOverride, s == "left" || s == "right" {
            self.dockSide = s
            UserDefaults.standard.set(s, forKey: sideDefaultsKey)
        } else if let saved = UserDefaults.standard.string(forKey: sideDefaultsKey), saved == "left" || saved == "right" {
            self.dockSide = saved
        }
    }

    private var desktopHudUrl: URL {
        URL(string: "\(baseHubUrlString)/?desktop=1") ?? URL(string: "http://127.0.0.1:4290/?desktop=1")!
    }

    private var dashboardUrl: URL {
        URL(string: "\(baseHubUrlString)/") ?? URL(string: "http://127.0.0.1:4290/")!
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        setupMenuBar()
        setupPanel()
        loadHudPage()

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleScreenChange),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )
    }

    func applicationWillTerminate(_ notification: Notification) {
        hoverMonitorTimer?.invalidate()
        hoverMonitorTimer = nil
        shrinkWorkItem?.cancel()
        retryWorkItem?.cancel()
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "fusionHud")
    }

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        updateStatusBarTitle()

        let menu = NSMenu()

        toggleExpandItem = NSMenuItem(
            title: "展开 / 收起侧边面板",
            action: #selector(menuToggleExpand),
            keyEquivalent: ""
        )
        toggleExpandItem.target = self
        menu.addItem(toggleExpandItem)

        pinMenuItem = NSMenuItem(
            title: "固定展开 (Pin)",
            action: #selector(menuTogglePin),
            keyEquivalent: ""
        )
        pinMenuItem.target = self
        menu.addItem(pinMenuItem)

        menu.addItem(NSMenuItem.separator())

        rightSideItem = NSMenuItem(
            title: "贴靠屏幕右侧",
            action: #selector(menuDockRight),
            keyEquivalent: ""
        )
        rightSideItem.target = self
        menu.addItem(rightSideItem)

        leftSideItem = NSMenuItem(
            title: "贴靠屏幕左侧",
            action: #selector(menuDockLeft),
            keyEquivalent: ""
        )
        leftSideItem.target = self
        menu.addItem(leftSideItem)

        menu.addItem(NSMenuItem.separator())

        let openItem = NSMenuItem(
            title: "在浏览器打开 Fusion 看板",
            action: #selector(menuOpenBrowser),
            keyEquivalent: ""
        )
        openItem.target = self
        menu.addItem(openItem)

        let reloadItem = NSMenuItem(
            title: "重新连接 HUD",
            action: #selector(menuReload),
            keyEquivalent: ""
        )
        reloadItem.target = self
        menu.addItem(reloadItem)

        menu.addItem(NSMenuItem.separator())

        let quitItem = NSMenuItem(
            title: "退出桌面 HUD",
            action: #selector(menuQuit),
            keyEquivalent: "q"
        )
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
        syncMenuStates()
    }

    private func updateStatusBarTitle() {
        guard let button = statusItem?.button else { return }
        button.title = pendingCount > 0 ? "⚡ \(pendingCount)" : "⚡"
        button.toolTip = pendingCount > 0
            ? "Fusion Agent HUD · \(pendingCount) 项待处理"
            : "Fusion Agent HUD"
    }

    private func syncMenuStates() {
        pinMenuItem?.state = isPinned ? .on : .off
        rightSideItem?.state = dockSide == "right" ? .on : .off
        leftSideItem?.state = dockSide == "left" ? .on : .off
        toggleExpandItem?.title = (isExpanded || isPinned) ? "收起侧边面板" : "展开侧边面板"
    }

    private func targetScreen() -> NSScreen? {
        if let main = NSScreen.main { return main }
        return NSScreen.screens.first
    }

    private func collapsedFrame() -> NSRect {
        guard let visible = targetScreen()?.visibleFrame else {
            return NSRect(x: 0, y: 200, width: collapsedPanelWidth, height: 220)
        }
        let h = max(120, min(380, dockHeight + 16))
        let y = round(visible.midY - h / 2)
        let x = dockSide == "left" ? visible.minX : visible.maxX - collapsedPanelWidth
        return NSRect(x: x, y: y, width: collapsedPanelWidth, height: h)
    }

    private func expandedFrame() -> NSRect {
        guard let visible = targetScreen()?.visibleFrame else {
            return NSRect(x: 0, y: 120, width: expandedPanelWidth, height: 560)
        }
        let collapsedH = max(120, min(380, dockHeight + 16))
        let h = max(collapsedH, min(visible.height - 28, max(drawerHeight + 20, 360)))
        let y = round(visible.midY - h / 2)
        let x = dockSide == "left" ? visible.minX : visible.maxX - expandedPanelWidth
        return NSRect(x: x, y: y, width: expandedPanelWidth, height: h)
    }

    private func setupPanel() {
        let initialFrame = collapsedFrame()
        panel = HudPanel(
            contentRect: initialFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isMovable = false
        panel.becomesKeyOnlyIfNeeded = true

        contentView = HudContentView(frame: NSRect(origin: .zero, size: initialFrame.size))
        contentView.wantsLayer = true
        contentView.layer?.backgroundColor = NSColor.clear.cgColor
        contentView.onMouseEntered = { [weak self] in
            self?.handlePointerEnter()
        }
        panel.contentView = contentView

        dockBlurView = NSVisualEffectView(frame: .zero)
        dockBlurView.material = .hudWindow
        dockBlurView.blendingMode = .behindWindow
        dockBlurView.state = .active
        dockBlurView.appearance = NSAppearance(named: .darkAqua)
        dockBlurView.wantsLayer = true
        dockBlurView.layer?.cornerRadius = 18
        dockBlurView.layer?.masksToBounds = true
        contentView.addSubview(dockBlurView)

        drawerBlurView = NSVisualEffectView(frame: .zero)
        drawerBlurView.material = .hudWindow
        drawerBlurView.blendingMode = .behindWindow
        drawerBlurView.state = .active
        drawerBlurView.appearance = NSAppearance(named: .darkAqua)
        drawerBlurView.wantsLayer = true
        drawerBlurView.layer?.cornerRadius = 24
        drawerBlurView.layer?.masksToBounds = true
        drawerBlurView.alphaValue = 0
        contentView.addSubview(drawerBlurView)

        let config = WKWebViewConfiguration()
        let userContent = WKUserContentController()
        userContent.add(self, name: "fusionHud")
        config.userContentController = userContent

        webView = FirstMouseWebView(frame: contentView.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 12.0, *) {
            webView.underPageBackgroundColor = .clear
        }
        contentView.addSubview(webView)

        layoutSubViews(forExpanded: false)
        panel.orderFrontRegardless()
    }

    private func layoutSubViews(forExpanded expanded: Bool) {
        let bounds = contentView.bounds
        let tabH = max(96, min(bounds.height - 8, dockHeight))
        let tabY = round((bounds.height - tabH) / 2)
        let tabX = dockSide == "left" ? 0 : max(0, bounds.width - dockTabWidth)
        dockBlurView.frame = NSRect(x: tabX, y: tabY, width: dockTabWidth, height: tabH)

        if let layer = dockBlurView.layer {
            if dockSide == "left" {
                layer.maskedCorners = [.layerMaxXMinYCorner, .layerMaxXMaxYCorner]
            } else {
                layer.maskedCorners = [.layerMinXMinYCorner, .layerMinXMaxYCorner]
            }
        }

        let maxDrawerH = max(200, bounds.height - 16)
        let drawH = max(200, min(maxDrawerH, drawerHeight))
        let drawY = round((bounds.height - drawH) / 2)
        let drawW = min(drawerWidth, max(200, bounds.width - dockTabWidth - drawerGap - 4))
        let drawX: CGFloat
        if dockSide == "left" {
            drawX = dockTabWidth + drawerGap
        } else {
            drawX = max(4, bounds.width - dockTabWidth - drawerGap - drawW)
        }
        drawerBlurView.frame = NSRect(x: drawX, y: drawY, width: drawW, height: drawH)

        if glassStyle == "frost" {
            drawerBlurView.material = .popover
            drawerBlurView.appearance = NSAppearance(named: .aqua)
        } else {
            drawerBlurView.material = .hudWindow
            drawerBlurView.appearance = NSAppearance(named: .darkAqua)
        }

        if !expanded && !isPinned {
            drawerBlurView.alphaValue = 0
        }
    }

    private func applyPanelGeometry() {
        let active = isExpanded || isPinned
        let targetFrame = active ? expandedFrame() : collapsedFrame()
        if panel.frame != targetFrame {
            panel.setFrame(targetFrame, display: true, animate: false)
            panel.invalidateShadow()
        }
        layoutSubViews(forExpanded: active)
    }

    private func loadHudPage() {
        retryWorkItem?.cancel()
        let req = URLRequest(url: desktopHudUrl, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        webView.load(req)
    }

    private func scheduleRetryLoad() {
        retryWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.loadHudPage()
        }
        retryWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + retryLoadInterval, execute: work)
    }

    private func handlePointerEnter() {
        expandPanel()
    }

    private func expandPanel() {
        shrinkWorkItem?.cancel()
        shrinkWorkItem = nil
        outsideSince = nil

        let wasExpanded = isExpanded
        isExpanded = true

        panel.setFrame(expandedFrame(), display: true, animate: false)
        layoutSubViews(forExpanded: true)
        drawerBlurView.animator().alphaValue = 1
        panel.invalidateShadow()

        if !wasExpanded {
            evalWeb("window.__fusionDesktopHud && window.__fusionDesktopHud.setExpanded(true);")
        }
        startHoverMonitor()
        syncMenuStates()
    }

    private func collapsePanel(force: Bool = false) {
        if isPinned && !force { return }
        if force && isPinned {
            isPinned = false
            evalWeb("window.__fusionDesktopHud && window.__fusionDesktopHud.setPinned(false);")
        }

        hoverMonitorTimer?.invalidate()
        hoverMonitorTimer = nil
        outsideSince = nil
        isExpanded = false

        evalWeb("window.__fusionDesktopHud && window.__fusionDesktopHud.setExpanded(false);")
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = drawerFadeOutDuration
            drawerBlurView.animator().alphaValue = 0
        }

        shrinkWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            guard !self.isExpanded && !self.isPinned else { return }
            self.panel.setFrame(self.collapsedFrame(), display: true, animate: false)
            self.layoutSubViews(forExpanded: false)
            self.panel.invalidateShadow()
            self.syncMenuStates()
        }
        shrinkWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + shrinkAfterCollapseDelay, execute: work)
        syncMenuStates()
    }

    private func startHoverMonitor() {
        hoverMonitorTimer?.invalidate()
        hoverMonitorTimer = Timer.scheduledTimer(withTimeInterval: hoverPollInterval, repeats: true) { [weak self] _ in
            self?.checkPointerPosition()
        }
        if let timer = hoverMonitorTimer {
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    private func checkPointerPosition() {
        if isPinned || !isExpanded {
            hoverMonitorTimer?.invalidate()
            hoverMonitorTimer = nil
            outsideSince = nil
            return
        }

        let mouse = NSEvent.mouseLocation
        let panelOrigin = panel.frame.origin
        let dockScreenRect = dockBlurView.frame.offsetBy(dx: panelOrigin.x, dy: panelOrigin.y).insetBy(dx: -10, dy: -10)
        let drawerScreenRect = drawerBlurView.frame.offsetBy(dx: panelOrigin.x, dy: panelOrigin.y).insetBy(dx: -10, dy: -10)
        // Include the 8px bridge between dock tab and drawer so moving across never collapses
        let bridgeRect = dockScreenRect.union(drawerScreenRect)

        let inside = dockScreenRect.contains(mouse) || drawerScreenRect.contains(mouse) || (
            mouse.y >= min(dockScreenRect.minY, drawerScreenRect.minY) &&
            mouse.y <= max(dockScreenRect.maxY, drawerScreenRect.maxY) &&
            mouse.x >= bridgeRect.minX &&
            mouse.x <= bridgeRect.maxX
        )

        if inside {
            outsideSince = nil
            return
        }

        if let since = outsideSince {
            if Date().timeIntervalSince(since) >= hoverCollapseDelay {
                collapsePanel()
            }
        } else {
            outsideSince = Date()
        }
    }

    private func evalWeb(_ js: String) {
        guard webLoaded else { return }
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func setDockSide(_ nextSide: String, notifyWeb: Bool) {
        guard nextSide == "left" || nextSide == "right" else { return }
        dockSide = nextSide
        UserDefaults.standard.set(nextSide, forKey: sideDefaultsKey)
        applyPanelGeometry()
        syncMenuStates()
        if notifyWeb {
            evalWeb("window.__fusionDesktopHud && window.__fusionDesktopHud.setSide('\(nextSide)');")
        }
    }

    private func setPinned(_ nextPinned: Bool, notifyWeb: Bool) {
        isPinned = nextPinned
        if nextPinned {
            expandPanel()
        } else {
            let mouse = NSEvent.mouseLocation
            if panel.frame.insetBy(dx: -10, dy: -10).contains(mouse) {
                startHoverMonitor()
            } else {
                collapsePanel()
            }
        }
        syncMenuStates()
        if notifyWeb {
            evalWeb("window.__fusionDesktopHud && window.__fusionDesktopHud.setPinned(\(nextPinned ? "true" : "false"));")
        }
    }

    @objc private func handleScreenChange() {
        applyPanelGeometry()
    }

    @objc private func menuToggleExpand() {
        if isExpanded || isPinned {
            collapsePanel(force: true)
        } else {
            expandPanel()
        }
    }

    @objc private func menuTogglePin() {
        setPinned(!isPinned, notifyWeb: true)
    }

    @objc private func menuDockRight() {
        setDockSide("right", notifyWeb: true)
    }

    @objc private func menuDockLeft() {
        setDockSide("left", notifyWeb: true)
    }

    @objc private func menuOpenBrowser() {
        NSWorkspace.shared.open(dashboardUrl)
    }

    @objc private func menuReload() {
        loadHudPage()
    }

    @objc private func menuQuit() {
        NSApplication.shared.terminate(nil)
    }

    // MARK: - WKScriptMessageHandler
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "fusionHud", let body = message.body as? [String: Any] else { return }
        guard let type = body["type"] as? String else { return }

        if type == "openBrowser" {
            if let raw = body["url"] as? String, let url = URL(string: raw),
               let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                NSWorkspace.shared.open(url)
            }
            return
        }

        if type == "geometry" {
            var needsGeometryUpdate = false

            if let dh = body["dockHeight"] as? NSNumber {
                let clamped = max(96, min(420, CGFloat(dh.doubleValue)))
                if abs(clamped - dockHeight) >= 2 {
                    dockHeight = clamped
                    needsGeometryUpdate = true
                }
            }
            if let drh = body["drawerHeight"] as? NSNumber {
                let clamped = max(260, min(700, CGFloat(drh.doubleValue)))
                if abs(clamped - drawerHeight) >= 2 {
                    drawerHeight = clamped
                    needsGeometryUpdate = true
                }
            }
            if let glass = body["glass"] as? String, glass == "obsidian" || glass == "frost" {
                if glass != glassStyle {
                    glassStyle = glass
                    needsGeometryUpdate = true
                }
            }
            if let count = body["pendingCount"] as? NSNumber {
                let nextCount = max(0, count.intValue)
                if nextCount != pendingCount {
                    pendingCount = nextCount
                    updateStatusBarTitle()
                }
            }
            if let side = body["side"] as? String, side == "left" || side == "right" {
                if side != dockSide {
                    dockSide = side
                    UserDefaults.standard.set(side, forKey: sideDefaultsKey)
                    needsGeometryUpdate = true
                }
            }
            if let pinned = body["pinned"] as? Bool, pinned != isPinned {
                isPinned = pinned
                if pinned {
                    shrinkWorkItem?.cancel()
                    isExpanded = true
                    drawerBlurView.animator().alphaValue = 1
                } else {
                    startHoverMonitor()
                }
                needsGeometryUpdate = true
            }
            if let webExpanded = body["expanded"] as? Bool, webExpanded && !isExpanded && !isPinned {
                expandPanel()
                needsGeometryUpdate = false
            }

            if needsGeometryUpdate {
                applyPanelGeometry()
                syncMenuStates()
            }
        }
    }

    // MARK: - WKNavigationDelegate
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webLoaded = true
        retryWorkItem?.cancel()
        if let overrideSide = explicitSideOverride, overrideSide == "left" || overrideSide == "right" {
            explicitSideOverride = nil
            evalWeb("window.__fusionDesktopHud && window.__fusionDesktopHud.setSide('\(overrideSide)');")
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme != "http" && scheme != "https" {
            decisionHandler(.allow)
            return
        }
        let hasDesktopFlag = URLComponents(url: url, resolvingAgainstBaseURL: false)?
            .queryItems?
            .contains(where: { $0.name == "desktop" && $0.value == "1" }) ?? false

        if navigationAction.navigationType == .linkActivated || !hasDesktopFlag {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        webLoaded = false
        scheduleRetryLoad()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        scheduleRetryLoad()
    }

    // MARK: - WKUIDelegate
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url,
           let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
            NSWorkspace.shared.open(url)
        }
        return nil
    }
}

// MARK: - Entry Point
func parseCliArg(_ name: String) -> String? {
    let args = CommandLine.arguments
    for i in 1..<args.count {
        if args[i] == name && i + 1 < args.count {
            return args[i + 1]
        }
        if args[i].hasPrefix("\(name)=") {
            return String(args[i].dropFirst(name.count + 1))
        }
    }
    return nil
}

let hubUrl = parseCliArg("--url") ?? "http://127.0.0.1:4290"
let sideArg = parseCliArg("--side")

let app = NSApplication.shared
let delegate = AppDelegate(hubUrl: hubUrl, sideOverride: sideArg)
app.delegate = delegate
app.run()
