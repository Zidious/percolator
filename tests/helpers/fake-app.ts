import type { HerdrApp, LayoutSwitch } from '../../src/herdr/app.ts';

/**
 * In-memory `HerdrApp`: records `newSpace` calls as `[name, folder]` and `switchLayout` names in `switches`;
 * `fail(message)` makes `newSpace` throw, `failSwitch(message)` makes `switchLayout` throw.
 */
export class FakeHerdrApp implements HerdrApp {
  calls: [string, string][] = [];
  /** id returned by `newSpace` */
  spaceId = 'space-1';
  /** layout names `switchLayout` was asked for */
  switches: string[] = [];
  /** what `switchLayout` returns */
  layoutResult: LayoutSwitch = 'switched';
  #failure: string | undefined;
  #switchFailure: string | undefined;

  fail(message: string): void {
    this.#failure = message;
  }

  failSwitch(message: string): void {
    this.#switchFailure = message;
  }

  async newSpace(name: string, folder: string): Promise<string> {
    this.calls.push([name, folder]);
    if (this.#failure !== undefined) throw new Error(this.#failure);
    return this.spaceId;
  }

  async switchLayout(name: string): Promise<LayoutSwitch> {
    this.switches.push(name);
    if (this.#switchFailure !== undefined) throw new Error(this.#switchFailure);
    return this.layoutResult;
  }
}
