import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

export type SubscriptionSnapshot<T> = T & { subscriptionId: string };

export interface SubscriptionObserver<T> {
  snapshot(snapshot: T): void;
  update(message: SessionOutboundMessage): void;
  /** A binary frame the host addressed to this subscription; the payload is a view. */
  binary?(payload: Uint8Array): void;
  error?(error: unknown): void;
}

/** A stable local lifetime. IDs change on reconnect; legacy IDs identify local listeners only. */
export interface OwnedSubscription<T> {
  readonly subscriptionId: string | null;
  readonly ready: Promise<SubscriptionSnapshot<T>>;
  subscribe(observer: SubscriptionObserver<SubscriptionSnapshot<T>>): () => void;
  release(): Promise<void>;
}

interface Registration {
  start(): void;
  disconnected(): void;
  accepts(message: SessionOutboundMessage): boolean;
  receive(message: SessionOutboundMessage): void;
  receiveBinary(payload: Uint8Array): void;
  release(): Promise<void>;
}

type Update = { message: SessionOutboundMessage } | { binary: Uint8Array };
export interface SubscriptionSource<T> {
  isCurrent(): boolean;
  replaceSnapshot(snapshot?: T, publish?: boolean): void;
}

export interface OwnedSubscriptionsHost {
  release(subscriptionId: string): Promise<void>;
  failed(error: unknown): void;
}

const MAX_BOOTSTRAP_UPDATES = 128;

/** Transport routing and lifetime only; query semantics remain with each domain. */
export class OwnedSubscriptions {
  private readonly registrations = new Set<Registration>();
  private readonly routes = new Map<string, Registration>();
  private generation = 0;
  private connected = false;

  constructor(private readonly host: OwnedSubscriptionsHost) {}

  observe<T>(
    request: (
      accept: (snapshot: T, publish?: boolean) => void,
      source: SubscriptionSource<T>,
    ) => Promise<T>,
    signal?: AbortSignal,
    requestFailed?: () => void,
    route?: {
      release(subscriptionId: string): Promise<void>;
      accepts(message: SessionOutboundMessage): boolean;
      onUpdate?(message: SessionOutboundMessage, source: SubscriptionSource<T>): boolean;
      onDisconnected?(): void;
      bufferUpdates?: boolean;
      replaySnapshot?(snapshot: SubscriptionSnapshot<T>): SubscriptionSnapshot<T> | undefined;
    },
  ): OwnedSubscription<T> {
    let id: string | null = null;
    let snapshot: SubscriptionSnapshot<T> | undefined;
    let pending: Promise<void> | null = null;
    let teardown: Promise<void> | null = null;
    let disposed = false;
    let started = false;
    let disconnected = false;
    let overflow = false;
    const buffered: Update[] = [];
    const observers = new Set<SubscriptionObserver<SubscriptionSnapshot<T>>>();
    let resolve!: (snapshot: SubscriptionSnapshot<T>) => void;
    let reject!: (error: unknown) => void;
    const ready = new Promise<SubscriptionSnapshot<T>>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    void ready.catch(() => {});

    const deliver = (
      observer: SubscriptionObserver<SubscriptionSnapshot<T>>,
      update?: Update,
      value = snapshot,
    ) => {
      try {
        if (update && "binary" in update) observer.binary?.(update.binary);
        else if (update) observer.update(update.message);
        else if (value) observer.snapshot(value);
      } catch (error) {
        this.host.failed(error);
      }
    };
    const releaseId = async () => {
      const released = id;
      id = null;
      if (!released) return;
      this.routes.delete(released);
      if (route) await route.release(released);
      else await this.host.release(released);
    };
    const buffer = (update: Update) => {
      if (buffered.length < MAX_BOOTSTRAP_UPDATES && !overflow) buffered.push(update);
      else {
        buffered.length = 0;
        overflow = true;
      }
    };
    const replaceSnapshot = (value: SubscriptionSnapshot<T> | undefined, publish: boolean) => {
      snapshot = value;
      buffered.length = 0;
      overflow = false;
      if (snapshot && publish && !disposed) {
        for (const observer of observers) deliver(observer);
      }
    };
    const sourceFor = (isCurrent: () => boolean): SubscriptionSource<T> => ({
      isCurrent,
      replaceSnapshot: (value, publish = true) => {
        if (!isCurrent()) return;
        if (value === undefined) return replaceSnapshot(undefined, false);
        assertSubscriptionSnapshot(value);
        if (value.subscriptionId !== id) return;
        replaceSnapshot(value, publish);
        if (publish) resolve(value);
      },
    });
    const notifyDisconnected = () => {
      if (!disconnected) return;
      disconnected = false;
      if (disposed) return;
      try {
        route?.onDisconnected?.();
      } catch (error) {
        this.host.failed(error);
      }
    };
    const registration: Registration = {
      start: () => {
        if (disposed || pending || id || !this.connected) return;
        // A reconnect can complete before the queued notification. Deliver the loss
        // first so it cannot invalidate a snapshot from the replacement source.
        notifyDisconnected();
        if (disposed || pending || id || !this.connected) return;
        started = true;
        const generation = this.generation;
        const isCurrent = () => !disposed && generation === this.generation;
        pending = request((value, publish = true) => {
          if (generation !== this.generation) return;
          assertSubscriptionSnapshot(value);
          id = value.subscriptionId;
          if (!disposed) this.routes.set(id, registration);
          replaceSnapshot(publish ? value : undefined, publish);
        }, sourceFor(isCurrent))
          .then(() => {
            if (isCurrent()) {
              if (!id) throw new Error("The host omitted its subscription snapshot");
              if (snapshot) resolve(snapshot);
            }
            return undefined;
          })
          .catch((error) => {
            if (generation !== this.generation) return;
            reject(error);
            for (const observer of observers) {
              try {
                observer.error?.(error);
              } catch (failure) {
                this.host.failed(failure);
              }
            }
            void handle.release().catch(this.host.failed);
            this.host.failed(error);
            requestFailed?.();
            return undefined;
          })
          .finally(() => {
            pending = null;
            if (generation !== this.generation && !disposed) registration.start();
          });
      },
      disconnected: () => {
        if (started && !disposed && route?.onDisconnected) {
          disconnected = true;
          // Let the host finish clearing the transport and its waiters first.
          queueMicrotask(notifyDisconnected);
        }
        started = false;
        id = null;
        snapshot = undefined;
        buffered.length = 0;
        overflow = false;
      },
      accepts: (message) => route?.accepts(message) ?? true,
      receive: (message) => {
        if (disposed || ("payload" in message && Object.is(message.payload, snapshot))) return;
        if (route?.onUpdate) {
          const sourceId = id;
          const generation = this.generation;
          const isCurrent = () => !disposed && id === sourceId && generation === this.generation;
          if (!route.onUpdate(message, sourceFor(isCurrent)) || !isCurrent()) return;
        }
        if (route?.bufferUpdates !== false) buffer({ message });
        for (const observer of observers) deliver(observer, { message });
      },
      receiveBinary: (payload) => {
        if (disposed) return;
        // Bytes wait only for the first observer; retaining them after would hold every frame.
        if (observers.size === 0) buffer({ binary: payload });
        for (const observer of observers) deliver(observer, { binary: payload });
      },
      release: () => {
        if (teardown) return teardown;
        disposed = true;
        signal?.removeEventListener("abort", abort);
        observers.clear();
        buffered.length = 0;
        if (id) this.routes.delete(id);
        // A host that already accepted keeps `ready` resolved, even if released in the same tick.
        if (snapshot) resolve(snapshot);
        else reject(new Error("Subscription released"));
        teardown = (async () => {
          await pending;
          await releaseId();
          this.registrations.delete(registration);
        })();
        return teardown;
      },
    };
    const abort = () => {
      void handle.release().catch(this.host.failed);
    };
    const handle: OwnedSubscription<T> = {
      get subscriptionId() {
        return id;
      },
      ready,
      release: registration.release,
      subscribe: (observer) => {
        if (disposed) throw new Error("Subscription released");
        observers.add(observer);
        if (overflow) {
          overflow = false;
          snapshot = undefined;
          void releaseId()
            .then(() => {
              registration.start();
              return undefined;
            })
            .catch(this.host.failed);
        } else {
          const replay =
            snapshot && route?.replaySnapshot ? route.replaySnapshot(snapshot) : snapshot;
          if (replay) deliver(observer, undefined, replay);
          for (const update of buffered) deliver(observer, update);
        }
        return () => {
          observers.delete(observer);
        };
      },
    };
    this.registrations.add(registration);
    if (signal?.aborted) abort();
    else {
      signal?.addEventListener("abort", abort, { once: true });
      registration.start();
    }
    return handle;
  }

  owns(message: SessionOutboundMessage): boolean {
    const payload = "payload" in message ? message.payload : message;
    return (
      "subscriptionId" in payload &&
      typeof payload.subscriptionId === "string" &&
      this.routes.get(payload.subscriptionId)?.accepts(message) === true
    );
  }

  receive(message: SessionOutboundMessage): void {
    const payload = "payload" in message ? message.payload : message;
    if ("subscriptionId" in payload && typeof payload.subscriptionId === "string") {
      const registration = this.routes.get(payload.subscriptionId);
      if (registration?.accepts(message)) registration.receive(message);
    }
  }

  receiveBinary(subscriptionId: string, payload: Uint8Array): void {
    this.routes.get(subscriptionId)?.receiveBinary(payload);
  }

  restore(): void {
    this.connected = true;
    for (const registration of this.registrations) registration.start();
  }

  disconnected(): void {
    this.connected = false;
    this.generation++;
    this.routes.clear();
    for (const registration of this.registrations) registration.disconnected();
  }

  async close(): Promise<void> {
    await Promise.all([...this.registrations].map((registration) => registration.release()));
  }
}

function assertSubscriptionSnapshot(value: unknown): asserts value is { subscriptionId: string } {
  if (
    value &&
    typeof value === "object" &&
    "subscriptionId" in value &&
    typeof value.subscriptionId === "string" &&
    value.subscriptionId
  )
    return;
  throw new Error("The host omitted its subscription ID");
}
