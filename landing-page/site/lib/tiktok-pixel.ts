// TikTok Pixel for basicdietksa.com (Events Manager: "Basic Diet Web - basicdietksa.com",
// ad account مؤسسة بيسك دايت_adv). Loaded only after the visitor accepts tracking.
export const TIKTOK_PIXEL_ID = "DCFVF3RC77UD5MKEMS40";

const TTQ_METHODS = [
  "page", "track", "identify", "instances", "debug", "on", "off", "once", "ready",
  "alias", "group", "enableCookie", "disableCookie", "holdConsent", "revokeConsent", "grantConsent",
] as const;

type TtqFn = (...args: unknown[]) => void;
export type Ttq = unknown[][] & {
  [K in (typeof TTQ_METHODS)[number]]: TtqFn;
} & {
  methods: readonly string[];
  setAndDefer: (target: Record<string, unknown>, method: string) => void;
  instance: (id: string) => unknown;
  load: (id: string, options?: Record<string, unknown>) => void;
  _i?: Record<string, unknown[] & { _u?: string }>;
  _t?: Record<string, number>;
  _o?: Record<string, Record<string, unknown>>;
};

declare global {
  interface Window {
    ttq?: Ttq;
    TiktokAnalyticsObject?: string;
  }
}

/** Typed port of TikTok's official base code: queues calls until events.js loads. */
export function initTikTokPixel() {
  if (window.ttq) return;
  window.TiktokAnalyticsObject = "ttq";
  const ttq = [] as unknown as Ttq;
  ttq.methods = TTQ_METHODS;
  ttq.setAndDefer = (target, method) => {
    target[method] = (...args: unknown[]) => {
      (target as unknown as unknown[][]).push([method, ...args]);
    };
  };
  for (const method of TTQ_METHODS) ttq.setAndDefer(ttq as unknown as Record<string, unknown>, method);
  ttq.instance = (id: string) => {
    const instance = (ttq._i?.[id] || []) as unknown as Record<string, unknown>;
    for (const method of TTQ_METHODS) ttq.setAndDefer(instance, method);
    return instance;
  };
  ttq.load = (id, options) => {
    const src = "https://analytics.tiktok.com/i18n/pixel/events.js";
    ttq._i = ttq._i || {};
    ttq._i[id] = [];
    ttq._i[id]._u = src;
    ttq._t = ttq._t || {};
    ttq._t[id] = Date.now();
    ttq._o = ttq._o || {};
    ttq._o[id] = options || {};
    const script = document.createElement("script");
    script.type = "text/javascript";
    script.async = true;
    script.src = `${src}?sdkid=${id}&lib=ttq`;
    script.dataset.tiktokPixel = id;
    document.head.appendChild(script);
  };
  window.ttq = ttq;
  ttq.load(TIKTOK_PIXEL_ID);
}
