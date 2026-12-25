import { RPCCommand } from "./command";
import { fetch } from "@tauri-apps/plugin-http";
import { type } from "@tauri-apps/plugin-os";
import { RPCEvent } from "./event";
import * as uuid from "uuid";
import WebSocket from "@tauri-apps/plugin-websocket";
import type { Message } from "@tauri-apps/plugin-websocket";
import { useAppStore as appStore, createUserStateItem } from "../store";
import type { AppActions, AppState } from "../store";
import { useNavigate, type NavigateFunction, useLocation } from "react-router-dom";
import { useEffect, useRef } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { RPCErrors } from "./errors";
import { Metric, track, trackEvent } from "@/metrics";
import { emit } from "@tauri-apps/api/event";
import { listen } from "@tauri-apps/api/event";
import { Event } from "@/constants";
import type { DiscordNotificationStatus, VoiceUser } from "@/types";
import { getVersion } from "@tauri-apps/api/app";
import { hash } from "@/utils/crypto";
import { invoke } from "@tauri-apps/api/core";
import Config from "@/config";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";

interface TokenResponse {
  access_token: string;
}

// create a thin wrapper around local storage to save and load an access token
class UserdataStore {
  private store = window.localStorage;

  private keys = {
    accessToken: "discord_access_token",
    accessTokenExpiry: "discord_access_token_expiry",
    userData: "user_data",
  } as const;

  get accessToken() {
    return this.store.getItem(this.keys.accessToken);
  }

  setAccessToken(token: string) {
    this.store.setItem(this.keys.accessToken, token);
  }

  setAccessTokenExpiry(dateString: string) {
    this.store.setItem(this.keys.accessTokenExpiry, dateString);
  }

  setUserdata(userdata: VoiceUser) {
    this.store.setItem(this.keys.userData, JSON.stringify(userdata));
  }

  removeAccessToken() {
    this.store.removeItem(this.keys.accessToken);
    this.store.removeItem(this.keys.accessTokenExpiry);
  }

  removeUserdata() {
    this.store.removeItem(this.keys.userData);
  }

  clearAuth() {
    this.removeAccessToken();
    this.removeUserdata();
  }
}

/**
 * Collection of events that are needed to sub to for voice states
 */
const SUBSCRIBABLE_EVENTS = [
  RPCEvent.SPEAKING_START,
  RPCEvent.SPEAKING_STOP,
  RPCEvent.VOICE_STATE_CREATE,
  RPCEvent.VOICE_STATE_DELETE,
  RPCEvent.VOICE_STATE_UPDATE,
];

export const APP_ID = "905987126099836938";
const WEBSOCKET_URL = "ws://127.0.0.1:6463";
const API_URL = "https://api.overlayed.dev";

interface DiscordPayload {
  cmd: `${RPCCommand}`;
  // TODO: how do i type this properly?
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args?: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data?: any;
  evt?: `${RPCEvent}` | null;
  nonce?: string;
}

interface DiscordNotificationPayload {
  title: string;
  body: string;
  iconUrl: string | null;
  deepLink: string;
  webUrl: string;
  notificationType: string;
}

/**
 * A generic manager the socket
 */
class SocketManager {
  public socket: WebSocket | null = null;
  public currentChannelId = null;
  // TODO: move this so we can use it in settings too
  public userdataStore: UserdataStore = new UserdataStore();
  public _navigate: NavigateFunction | null = null;
  public isConnected = false;
  public version: string | undefined;
  private reauthorizeUnlisten: UnlistenFn | null = null;
  private notificationStatus: DiscordNotificationStatus = "connecting";
  private lastNotificationAt: number | null = null;
  private notificationSubscribeTimer: ReturnType<typeof setTimeout> | null = null;
  private reauthNotificationPending = false;
  // @ts-expect-error need better types
  public soundBoardItemsResolver = Promise.withResolvers();

  private navigate(url: string) {
    if (window.location.hash.includes("#settings")) return;
    this._navigate?.(url);
  }

  /**
   * Setup the websocket connection and listen for messages
   */
  async init(navigate: NavigateFunction) {
    console.log("Init web socket manager");
    this.disconnect();
    void this.setNotificationStatus("connecting");

    this.reauthorizeUnlisten = await listen(Event.ReauthorizeDiscordNotifications, () => {
      this.reauthorizeDiscord();
    });

    this._navigate = navigate;
    this.version = await getVersion();

    const connectionUrl = `${WEBSOCKET_URL}/?v=1&client_id=${APP_ID}`;
    try {
      this.socket = await WebSocket.connect(connectionUrl, {
        headers: {
          origin: API_URL,
        },
      });

      this.isConnected = true;

      this.socket.addListener(this.onMessage.bind(this));
    } catch (e) {
      console.log(e);
      this.isConnected = false;
      void this.setNotificationStatus("error", "Could not connect to Discord RPC.");
      this.navigate("/error");

      await this.unpin();
    }

    // subscribe to local storage events to see if we need to move the user to the auth page
    window.addEventListener("storage", e => {
      if (e.key === "discord_access_token" && !e.newValue) {
        this.store.setMe(null);
        this.store.setCurrentChannel(null);
        this.store.clearUsers();
        this.navigate("/");
      }

      if (e.key === "user_data" && !e.newValue) {
        this.store.setMe(null);
        this.store.setCurrentChannel(null);
        this.store.clearUsers();
      }
    });
  }

  public disconnect() {
    this.socket?.disconnect();
    this.isConnected = false;
    this.reauthorizeUnlisten?.();
    this.reauthorizeUnlisten = null;
    if (this.notificationSubscribeTimer) {
      clearTimeout(this.notificationSubscribeTimer);
      this.notificationSubscribeTimer = null;
    }
  }

  // we have to call the store to get the latest values
  private get store(): AppState & AppActions {
    return appStore.getState();
  }

  /**
   * Authenticate with discord by having the user approve the app
   */
  private authenticate() {
    void this.setNotificationStatus("authorizing");
    this.send({
      args: {
        client_id: APP_ID,
        scopes: [
          "identify",
          "rpc",
          // TODO: when we need soundboard we can enable these scopes
          // "guilds",
          "rpc.notifications.read",
          // TODO: how do you use other scopes 🤔
          // "rpc.activities.write",
          // "rpc.voice.read",
          // "rpc.voice.write",
          // "rpc.video.read",
          // "rpc.video.write",
          // "rpc.screenshare.read",
          // "rpc.screenshare.write",
        ],
      },
      cmd: RPCCommand.AUTHORIZE,
    });
  }

  private login(accessToken: string) {
    void this.setNotificationStatus("authorizing");
    this.send({
      cmd: RPCCommand.AUTHENTICATE,
      args: { access_token: accessToken },
    });
  }

  // TODO: this could live as a generic util and not on this class if we ever need it elsewhere
  private async unpin() {
    // unpin the overlay if there is an error
    return invoke("set_pin", {
      value: false,
    });
  }

  /**
   * Message listener when we get message from discord
   * @param payload a JSON object of the parsed message
   */
  private async onMessage(event: Message) {
    // TODO: this has to be a bug in the upstream lib, we should get a proper code
    // and not have to check the raw dawg string to see if something is wrong
    if (typeof event === "string" && (event as string).includes("Connection reset without closing handshake")) {
      this.navigate("/error");

      await this.unpin();
    }

    // TODO: does this ever happen?
    if (event.type === "Close") this.navigate?.("/error");

    if (event.type !== "Text") {
      return;
    }

    const payload: DiscordPayload = JSON.parse(event.data);

    // TODO: we need a client side logger with levels too so that we can enable this
    // console.log(payload);

    // either the token is good and valid and we can login otherwise prompt them approve
    if (payload.evt === RPCEvent.READY) {
      const acessToken = this.userdataStore.accessToken;

      if (acessToken) {
        this.login(acessToken);
      } else {
        this.authenticate();
      }
    }

    if (payload.cmd === RPCCommand.SUBSCRIBE && payload.data?.evt === RPCEvent.NOTIFICATION_CREATE) {
      void this.setNotificationStatus("active");
    }

    if (payload.cmd === RPCCommand.SUBSCRIBE && payload.evt === RPCEvent.ERROR) {
      const message = typeof payload.data?.message === "string" ? payload.data.message : "Discord rejected the notification subscription.";
      void this.setNotificationStatus("error", message);
    }

    if (payload.evt === RPCEvent.VOICE_STATE_DELETE) {
      // if its my user clear the channel
      if (payload.data.user.id === this.store.me?.id) {
        this.store.clearUsers();

        // we left the channel so we need to unsub for events
        if (this.store.currentChannel) {
          this.channelEvents(RPCCommand.UNSUBSCRIBE, this.store.currentChannel.id);
        }
      }

      this.store.removeUser(payload.data.user.id);

      // inform settings window for events other than me
      if (this.store.me?.id !== payload.data.user.id) {
        await emit(Event.UserLogUpdate, {
          ...createUserStateItem(payload.data),
          event: "leave",
          timestamp: Date.now(),
        });
      }
    }

    if (payload.evt === RPCEvent.VOICE_STATE_CREATE) {
      this.store.addUser(payload.data);

      // inform settings window for events other than me
      if (this.store.me?.id !== payload.data.user.id) {
        await emit(Event.UserLogUpdate, { ...createUserStateItem(payload.data), event: "join", timestamp: Date.now() });
      }
    }

    if (payload.evt === RPCEvent.VOICE_STATE_UPDATE) {
      this.store.updateUser(payload.data);
    }

    if (payload.evt === RPCEvent.NOTIFICATION_CREATE) {
      this.lastNotificationAt = Date.now();
      void this.setNotificationStatus("active");
      const notificationsEnabled = await Config.get("discordMessageNotifications");

      if (notificationsEnabled) {
        const notificationData = (payload.data ?? {}) as Record<string, unknown>;
        const title = this.getNotificationTitle(notificationData);
        const body = this.getNotificationBody(notificationData);
        const iconUrl = this.getNotificationIconUrl(notificationData);
        const deepLink = this.getNotificationDeepLink(notificationData);
        const webUrl = this.getNotificationWebUrl(notificationData);
        const notificationType = this.getNotificationType(notificationData);

        await emit(Event.DiscordNotification, {
          title,
          body: body || title || "New Discord notification",
          iconUrl,
          deepLink,
          webUrl,
          notificationType,
        } satisfies DiscordNotificationPayload);
      }
    }

    if (payload.cmd === RPCCommand.GET_SOUNDBOARD_SOUNDS) {
      // update the Promise
      this.soundBoardItemsResolver.resolve(payload.data);
    }

    // VOICE_CHANNEL_SELECT	sent when the client joins a voice channel
    if (payload.evt === RPCEvent.VOICE_CHANNEL_SELECT) {
      if (payload.data.channel_id === null) {
        this.store.clearUsers();

        if (this.store.currentChannel) {
          this.channelEvents(RPCCommand.UNSUBSCRIBE, this.store.currentChannel.id);
        }

        // after unsub we clear the channel
        this.store.setCurrentChannel(null);
      }

      // try to find the user
      this.requestUserChannel();

      // TODO: is this needed cause it's just the id for some reason
      this.store.setCurrentChannel(payload.data.channel_id);
      if (payload.data?.channel_id) {
        this.send({
          cmd: RPCCommand.GET_CHANNEL,
          args: {
            channel_id: payload.data.channel_id,
          },
        });
      }

      // track user joining a channel
      track(Metric.ChannelJoin, 1);
    }

    // we got a token back from discord let's fetch an access token
    if (payload.cmd === RPCCommand.AUTHORIZE) {
      const { code } = payload.data;
      const res = await fetch(`${API_URL}/token`, {
        method: "POST",
        body: JSON.stringify({ code }),
      });

      const text: TokenResponse = await res.json();
      // we need send the token to discord
      this.userdataStore.setAccessToken(text.access_token);

      // login with the token
      this.login(text.access_token);
    }

    // GET_SELECTED_VOICE_CHANNEL	used to get the current voice channel the client is in
    if (payload.cmd === RPCCommand.GET_SELECTED_VOICE_CHANNEL) {
      if (payload.data?.id) {
        // sub to channel events
        this.channelEvents(RPCCommand.SUBSCRIBE, payload.data.id);
        // set all the user in the channel
        this.store.setUsers(payload.data.voice_states);

        // set the current channel
        this.store.setCurrentChannel(payload.data);
      }
    }

    // console.log(payload);
    // we are ready to do things cause we are fully authed
    if (payload.cmd === RPCCommand.AUTHENTICATE && payload.evt === RPCEvent.ERROR) {
      // These are recoverable auth issues (e.g. expired/revoked token),
      // so clear auth state and send the user back to the reauth screen.
      const shouldReauth = [
        RPCErrors.INVALID_CLIENTID,
        RPCErrors.INVALID_TOKEN,
        RPCErrors.INVALID_USER,
        RPCErrors.OAUTH2_ERROR,
      ].includes(payload.data.code);

      if (shouldReauth) {
        void this.setNotificationStatus("reauthorize_required", "Discord authorization expired or was revoked.");
        this.userdataStore.clearAuth();
        this.store.setMe(null);
        this.store.setCurrentChannel(null);
        this.store.clearUsers();
        this.navigate("/");
        track(Metric.DiscordAuthed, 0);
        return;
      }

      this.store.pushError(payload.data.message);
      void this.setNotificationStatus("error", payload.data.message);

      // move to the error page
      this.navigate("/error");

      // track error metric
      track(Metric.DiscordAuthed, 0);
    } else if (payload?.cmd === RPCCommand.AUTHENTICATE) {
      const scopes = Array.isArray(payload.data?.scopes) ? payload.data.scopes : [];
      const canReadNotifications = scopes.includes("rpc.notifications.read");
      void this.setNotificationStatus(
        canReadNotifications ? "subscribing" : "missing_scope",
        canReadNotifications ? undefined : "Reauthorize Discord to grant rpc.notifications.read."
      );

      // track success metric
      track(Metric.DiscordAuthed, 1);

      // track user session anonymously for sensitive bits
      // TODO: we should allSettled these promises?
      trackEvent(Metric.DiscordUser, {
        id: await hash(payload.data.user.id),
        username: await hash(payload.data.user.username),
        discordAppId: APP_ID,
        os: await type(),
        version: this.version,
      });

      // subscribe to channel select events
      this.send({
        cmd: RPCCommand.SUBSCRIBE,
        evt: RPCEvent.VOICE_CHANNEL_SELECT,
      });

      if (canReadNotifications) {
        this.send({
          cmd: RPCCommand.SUBSCRIBE,
          evt: RPCEvent.NOTIFICATION_CREATE,
        });
        this.notificationSubscribeTimer = setTimeout(() => {
          if (this.notificationStatus === "subscribing") {
            void this.setNotificationStatus("error", "Discord did not confirm the notification subscription.");
          }
        }, 8000);
      }

      // try to find the user
      this.requestUserChannel();

      this.userdataStore.setAccessTokenExpiry(payload.data.expires);
      this.store.setMe(payload.data.user);

      // store in localstorage that we have auth
      this.userdataStore.setUserdata(payload.data.user);

      // move the view to /channel
      this.navigate("/channel");
    }

    if (payload.evt === RPCEvent.SPEAKING_START || payload.evt === RPCEvent.SPEAKING_STOP) {
      const isSpeaking = payload.evt !== RPCEvent.SPEAKING_START;
      this.store.setTalking(payload.data.user_id, !isSpeaking);
    }

    // when we move channels we get a new list of users
    if (payload.cmd === RPCCommand.GET_CHANNEL) {
      this.requestUserChannel();
    }
  }

  /**
   * Request to get the current channel the user is in
   * The client will respond with the GET_SELECTED_VOICE_CHANNEL event
   *
   */
  private requestUserChannel() {
    this.send({
      cmd: RPCCommand.GET_SELECTED_VOICE_CHANNEL,
    });
  }

  /** Get the soundboard items */
  public async getSoundBoardItems() {
    await this.send({
      cmd: RPCCommand.GET_SOUNDBOARD_SOUNDS,
    });

    return this.soundBoardItemsResolver.promise;
  }

  /**
   * Send a message to discord
   * @param payload {DiscordPayload} the payload to send
   */
  public send(payload: DiscordPayload) {
    return this.socket?.send(
      JSON.stringify({
        ...payload,
        nonce: uuid.v4(),
      })
    );
  }

  /**
   * These method will allow you to sub/unsub to channel events
   * that are defined in SUBSCRIBABLE_EVENTS
   * @param cmd {RPCCommand} SUBSCRIBE or SUBSCRIBE
   * @param channelId The channel to subscribe to events in
   */
  channelEvents(cmd: RPCCommand.SUBSCRIBE | RPCCommand.UNSUBSCRIBE, channelId: string) {
    SUBSCRIBABLE_EVENTS.forEach(eventName =>
      this.send({
        cmd,
        args: { channel_id: channelId },
        evt: eventName,
      })
    );
  }

  private getNotificationTitle(data: Record<string, unknown>): string {
    const channelName = data.channel_name;
    if (typeof channelName === "string" && channelName.trim().length > 0) {
      return `Discord • #${channelName}`;
    }

    const title = data.title;
    if (typeof title === "string" && title.trim().length > 0) {
      return `Discord • ${title}`;
    }

    return "Discord";
  }

  private getNotificationBody(data: Record<string, unknown>): string {
    const body = data.body;
    if (typeof body === "string" && body.trim().length > 0) {
      return body;
    }

    const messageRecord = this.getRecord(data.message);
    if (messageRecord) {
      const nestedContent = this.getStringFromKeys(messageRecord, ["content", "body", "message"]);
      if (nestedContent) {
        return nestedContent;
      }
    }

    const message = data.message;
    if (typeof message === "string" && message.trim().length > 0) {
      return message;
    }

    const content = data.content;
    if (typeof content === "string" && content.trim().length > 0) {
      return content;
    }

    return "";
  }

  private getNotificationIconUrl(data: Record<string, unknown>): string | null {
    const messageRecord = this.getRecord(data.message);
    const nestedAuthor = messageRecord ? this.getRecord(messageRecord.author) : null;
    const author = nestedAuthor ?? this.getRecord(data.author) ?? this.getRecord(data.user);
    if (author) {
      const authorAvatar = this.getStringFromKeys(author, ["avatar_url", "avatarUrl"]);
      if (authorAvatar && authorAvatar.startsWith("http")) {
        return authorAvatar;
      }

      const authorId = this.getStringFromKeys(author, ["id", "user_id", "userId"]);
      const authorAvatarHash = this.getStringFromKeys(author, ["avatar", "avatar_hash", "avatarHash"]);
      if (authorId && authorAvatarHash) {
        return `https://cdn.discordapp.com/avatars/${authorId}/${authorAvatarHash}.png?size=128`;
      }
    }

    const guild = this.getRecord(data.guild);
    if (guild) {
      const guildIconUrl = this.getStringFromKeys(guild, ["icon_url", "iconUrl"]);
      if (guildIconUrl && guildIconUrl.startsWith("http")) {
        return guildIconUrl;
      }

      const guildId = this.getStringFromKeys(guild, ["id", "guild_id", "guildId"]);
      const guildIconHash = this.getStringFromKeys(guild, ["icon", "icon_hash", "iconHash"]);
      if (guildId && guildIconHash) {
        return `https://cdn.discordapp.com/icons/${guildId}/${guildIconHash}.png?size=128`;
      }
    }

    const rootGuildId = this.getStringFromKeys(data, ["guild_id", "guildId"]);
    const rootGuildIconHash = this.getStringFromKeys(data, ["guild_icon", "guildIcon", "icon", "icon_hash", "iconHash"]);
    if (rootGuildId && rootGuildIconHash) {
      return `https://cdn.discordapp.com/icons/${rootGuildId}/${rootGuildIconHash}.png?size=128`;
    }

    const directIconUrl = this.getStringFromKeys(data, ["icon_url", "iconUrl", "image_url", "imageUrl"]);
    if (directIconUrl && directIconUrl.startsWith("http")) {
      return directIconUrl;
    }

    return null;
  }

  private getStringFromKeys(data: Record<string, unknown>, keys: string[]): string | null {
    for (const key of keys) {
      const value = data[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return value;
      }
    }

    return null;
  }

  private getRecord(value: unknown): Record<string, unknown> | null {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }

    return null;
  }

  private getNotificationDeepLink(data: Record<string, unknown>): string {
    const url = this.getStringFromKeys(data, ["url", "deep_link", "deepLink", "link"]);
    if (url && url.startsWith("discord://")) {
      return url;
    }

    const notificationType = this.getNotificationType(data);

    const channelId = this.getStringFromKeys(data, ["channel_id", "channelId"]);
    const guildId = this.getStringFromKeys(data, ["guild_id", "guildId"]);

    if (notificationType === "call") {
      if (channelId && guildId) {
        return `discord://-/channels/${guildId}/${channelId}`;
      }

      if (channelId) {
        return `discord://-/channels/@me/${channelId}`;
      }

      return "discord://-/";
    }

    if (channelId && guildId) {
      return `discord://-/channels/${guildId}/${channelId}`;
    }

    if (channelId) {
      return `discord://-/channels/@me/${channelId}`;
    }

    return "discord://-/channels/@me";
  }

  private getNotificationWebUrl(data: Record<string, unknown>): string {
    const notificationType = this.getNotificationType(data);
    const channelId = this.getStringFromKeys(data, ["channel_id", "channelId"]);
    const guildId = this.getStringFromKeys(data, ["guild_id", "guildId"]);

    if (notificationType === "call") {
      if (channelId && guildId) {
        return `https://discord.com/channels/${guildId}/${channelId}`;
      }

      if (channelId) {
        return `https://discord.com/channels/@me/${channelId}`;
      }

      return "https://discord.com/channels/@me";
    }

    if (channelId && guildId) {
      return `https://discord.com/channels/${guildId}/${channelId}`;
    }

    if (channelId) {
      return `https://discord.com/channels/@me/${channelId}`;
    }

    return "https://discord.com/channels/@me";
  }

  private getNotificationType(data: Record<string, unknown>): string {
    const nestedMessage = this.getRecord(data.message);
    const typeCandidate = this.getStringFromKeys(data, ["type", "notification_type", "notificationType"]);
    const nestedTypeCandidate = nestedMessage
      ? this.getStringFromKeys(nestedMessage, ["type", "notification_type", "notificationType"])
      : null;

    const normalized = (nestedTypeCandidate ?? typeCandidate ?? "message").toLowerCase();
    if (normalized.includes("call") || normalized.includes("ring")) {
      return "call";
    }

    return "message";
  }

  private async setNotificationStatus(status: DiscordNotificationStatus, detail?: string) {
    const requiresReauthorization = status === "missing_scope" || status === "reauthorize_required";
    const shouldNotify = requiresReauthorization && !this.reauthNotificationPending;
    this.reauthNotificationPending = requiresReauthorization;
    this.notificationStatus = status;
    if (status !== "subscribing" && this.notificationSubscribeTimer) {
      clearTimeout(this.notificationSubscribeTimer);
      this.notificationSubscribeTimer = null;
    }
    const state = { status, detail, lastNotificationAt: this.lastNotificationAt };
    window.localStorage.setItem("overlayed:discord-notification-status", JSON.stringify(state));
    await emit(Event.DiscordNotificationStatus, state);

    try {
      await invoke("set_discord_reauth_needed", {
        needed: status === "missing_scope" || status === "reauthorize_required",
      });
    } catch (error) {
      console.warn("Could not update the Discord tray status", error);
    }

    if (shouldNotify) {
      await this.notifyReauthorizationRequired(detail);
    }
  }

  private async notifyReauthorizationRequired(detail?: string) {
    try {
      if ((await type()) !== "windows") return;

      let permissionGranted = await isPermissionGranted();
      if (!permissionGranted) {
        permissionGranted = (await requestPermission()) === "granted";
      }

      if (!permissionGranted) return;

      await sendNotification({
        title: "Discord authorization needed",
        body:
          detail ??
          "Open Overlayed's system tray menu and choose Reauthorize Discord notifications.",
      });
    } catch (error) {
      console.warn("Could not show the Discord reauthorization system notification", error);
    }
  }

  private reauthorizeDiscord() {
    this.userdataStore.clearAuth();
    this.store.setMe(null);
    this.store.setCurrentChannel(null);
    this.store.clearUsers();
    this.navigate("/");
    this.authenticate();
  }
}

// hook to get the socket SocketManager
export const useSocket = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const socketRef = useRef<SocketManager | null>(null);

  useEffect(() => {
    if (location.pathname === "/settings" || location.pathname === "/notification") {
      return;
    }

    if (socketRef.current) {
      console.log("Socket already initialized");
      return;
    }

    console.log("Initializing websocket...");
    const socketManager = new SocketManager();
    socketManager.init(navigate);

    socketRef.current = socketManager;
  }, []);

  return socketRef.current;
};
