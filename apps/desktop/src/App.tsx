import { Routes, Route, useLocation } from "react-router-dom";
import { MainView } from "./views/main";
import { ChannelView } from "./views/channel";

import { SettingsView } from "./views/settings";
import { ErrorView } from "./views/error";
import { NavBar } from "./components/nav-bar";
import { usePin } from "./hooks/use-pin";
import { useAlign } from "./hooks/use-align";
import { useDisableWebFeatures } from "./hooks/use-disable-context-menu";
import { useUpdate } from "./hooks/use-update";
import { useAppStore } from "./store";
import { Toaster } from "./components/ui/toaster";
import { useEffect, useRef, useState } from "react";
import { useSocket } from "./rpc/manager";
import { cn } from "./utils/tw";
import Config from "./config";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Event } from "./constants";
import { NotificationCard, NotificationOverlay, type DiscordNotificationPayload } from "./views/notification-overlay";

function App() {
  useDisableWebFeatures();
  useSocket();

  const location = useLocation();
  const isSettingsWindow = location.pathname === "/settings";
  const { pin } = usePin();
  const [inlineNotification, setInlineNotification] = useState<{
    payload: DiscordNotificationPayload;
    x: number;
    y: number;
  } | null>(null);
  const notificationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notificationSequence = useRef(0);

  useEffect(() => {
    return () => {
      if (notificationTimer.current) clearTimeout(notificationTimer.current);
    };
  }, []);

  useEffect(() => {
    const styleForLog = "font-size: 20px; color: #00dffd";
    console.log(`%cOverlayed ${window.location.hash} Window`, styleForLog);
  }, []);

  useEffect(() => {
    if (location.pathname === "/notification") return;

    (async () => {
      const config = await Config.getConfig();
      await invoke("set_hide_taskbar_when_pinned", {
        hideTaskbarWhenPinned: config.hideTaskbarWhenPinned,
      });
      await invoke("set_minimize_to_tray", {
        minimizeToTray: config.minimizeToTray,
      });
    })();
  }, [location.pathname]);

  useEffect(() => {
    if (location.pathname === "/settings" || location.pathname === "/notification") return;

    const unlisten = listen<DiscordNotificationPayload>(Event.DiscordNotification, event => {
      const sequence = ++notificationSequence.current;
      const placementRoot = document.getElementById("channel-placement-root");
      const placementRect = placementRoot?.getBoundingClientRect();

      void (async () => {
        const [config, mainVisible] = await Promise.all([
          Config.getConfig(),
          pin ? getCurrentWindow().isVisible() : Promise.resolve(false),
        ]);
        if (sequence !== notificationSequence.current) return;

        const x = (placementRect?.left ?? 0) + config.notificationOverlayX;
        const y = (placementRect?.top ?? 0) + config.notificationOverlayY;
        if (notificationTimer.current) clearTimeout(notificationTimer.current);

        if (pin && mainVisible) {
          setInlineNotification({ payload: event.payload, x, y });
          notificationTimer.current = setTimeout(() => setInlineNotification(null), 3200);
        } else {
          setInlineNotification(null);
          await invoke("show_discord_notification", { payload: event.payload, x, y });
        }
      })().catch(error => console.error("Could not display Discord notification", error));
    });

    return () => {
      notificationSequence.current++;
      void unlisten.then(dispose => dispose());
    };
  }, [location.pathname, pin]);

  const { update } = useUpdate();
  const { visible } = useAppStore();

  const { horizontal, setHorizontalDirection } = useAlign();
  const visibleClass = visible ? "opacity-100" : "opacity-0";

  if (location.pathname === "/notification") {
    return <NotificationOverlay />;
  }

  return (
    <div
      className={cn(
        `text-white h-screen select-none rounded-lg flex flex-col ${visibleClass}`,
        // Only show the border on the overlay (main) window when not pinned.
        pin || isSettingsWindow ? null : "border border-zinc-600"
      )}
    >
      <NavBar
        isUpdateAvailable={update?.available ?? false}
        pin={pin}
        alignDirection={horizontal}
        setAlignDirection={setHorizontalDirection}
      />
      <Toaster />
      <div
        className="pointer-events-none fixed z-50"
        style={{ left: inlineNotification?.x, top: inlineNotification?.y }}
      >
        <NotificationCard notification={inlineNotification?.payload ?? null} />
      </div>
      <Routes>
        <Route path="/" element={<MainView />} />
        <Route path="/channel" element={<ChannelView alignDirection={horizontal} />} />
        <Route path="/settings" element={<SettingsView update={update} />} />
        <Route path="/error" element={<ErrorView />} />
      </Routes>
    </div>
  );
}

export default App;
