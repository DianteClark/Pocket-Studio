/**
 * Input mapped to named actions ("left", "jump") instead of raw keys, so
 * games never hard-code keys and players can rebind them.
 * State changes are latched once per logic tick by `update()`, so "pressed"
 * is true for exactly one tick, however fast the screen refreshes.
 */
export type ActionMap = Record<string, string[]>;

export const DEFAULT_ACTIONS: ActionMap = {
  left: ['ArrowLeft', 'KeyA'],
  right: ['ArrowRight', 'KeyD'],
  up: ['ArrowUp', 'KeyW'],
  down: ['ArrowDown', 'KeyS'],
  jump: ['Space', 'KeyZ'],
  action: ['KeyX', 'Enter'],
};

export class Input {
  private live = new Set<string>();
  /** Actions pressed since the last tick, even if already released: a quick tap still counts. */
  private tapped = new Set<string>();
  private now = new Set<string>();
  private prev = new Set<string>();
  private keyToActions = new Map<string, string[]>();
  private detachFns: (() => void)[] = [];

  constructor(actions: ActionMap = DEFAULT_ACTIONS) {
    this.setActions(actions);
  }

  setActions(actions: ActionMap) {
    this.keyToActions.clear();
    for (const [action, keys] of Object.entries(actions)) {
      for (const k of keys) {
        const list = this.keyToActions.get(k) ?? [];
        list.push(action);
        this.keyToActions.set(k, list);
      }
    }
  }

  /** Raw key change (KeyboardEvent.code). Called by DOM listeners, or by tests and replays. */
  setKey(code: string, down: boolean) {
    for (const action of this.keyToActions.get(code) ?? []) {
      // Track per key so releasing one of two bound keys doesn't release the action.
      const token = `${action}\u0000${code}`;
      if (down) {
        this.live.add(token);
        this.tapped.add(action);
      } else this.live.delete(token);
    }
  }

  /** Latch the current state. Call once at the start of every logic tick. */
  update() {
    [this.prev, this.now] = [this.now, this.prev];
    this.now.clear();
    for (const token of this.live) this.now.add(token.slice(0, token.indexOf('\u0000')));
    for (const action of this.tapped) this.now.add(action);
    this.tapped.clear();
  }

  /** Actions held this tick (what a recording stores). */
  get current(): string[] {
    return [...this.now];
  }

  /** Replay a recorded tick instead of reading the keyboard (rewind / replays). */
  replay(actions: readonly string[]) {
    [this.prev, this.now] = [this.now, this.prev];
    this.now.clear();
    for (const a of actions) this.now.add(a);
  }

  /** Set the held actions without advancing (so "pressed" works right after a seek). */
  restoreCurrent(actions: readonly string[]) {
    this.now = new Set(actions);
  }

  isDown(action: string): boolean {
    return this.now.has(action);
  }
  pressed(action: string): boolean {
    return this.now.has(action) && !this.prev.has(action);
  }
  released(action: string): boolean {
    return !this.now.has(action) && this.prev.has(action);
  }
  /** -1, 0 or 1 from a pair of actions, e.g. axis('left', 'right'). */
  axis(negative: string, positive: string): number {
    return (this.isDown(positive) ? 1 : 0) - (this.isDown(negative) ? 1 : 0);
  }

  /** Listen to keyboard events on a DOM target. */
  attach(target: Window | HTMLElement) {
    const down = (e: Event) => {
      const k = e as KeyboardEvent;
      if (this.keyToActions.has(k.code)) k.preventDefault();
      this.setKey(k.code, true);
    };
    const up = (e: Event) => this.setKey((e as KeyboardEvent).code, false);
    const blur = () => {
      this.live.clear();
      this.tapped.clear();
    };
    target.addEventListener('keydown', down);
    target.addEventListener('keyup', up);
    target.addEventListener('blur', blur);
    this.detachFns.push(() => {
      target.removeEventListener('keydown', down);
      target.removeEventListener('keyup', up);
      target.removeEventListener('blur', blur);
    });
  }

  detach() {
    for (const f of this.detachFns) f();
    this.detachFns = [];
    this.live.clear();
    this.tapped.clear();
  }
}
