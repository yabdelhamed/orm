import type { SessionSettings } from '@internal/framework-components/components';
import type { ClientBase } from 'pg';

/**
 * Ensures the session settings a target declares on each pg client a driver uses: it sets them with one statement before the client's first use, and again after the client was handed out for exclusive use, whose holder may have changed or reset its session.
 */
export class SessionSettingsGuard {
  readonly #entries: readonly (readonly [string, string])[];
  readonly #ensured = new WeakSet<ClientBase>();

  constructor(sessionSettings: SessionSettings) {
    this.#entries = Object.entries(sessionSettings);
  }

  needs(client: ClientBase): boolean {
    return this.#entries.length > 0 && !this.#ensured.has(client);
  }

  /** Sets the settings on a client that {@link SessionSettingsGuard.needs} them. */
  async ensure(client: ClientBase): Promise<void> {
    const calls = this.#entries.map(
      (_, index) => `set_config($${index * 2 + 1}, $${index * 2 + 2}, false)`,
    );
    await client.query(`SELECT ${calls.join(', ')}`, this.#entries.flat());
    this.#ensured.add(client);
  }

  /** Marks a client returned from exclusive use, so its settings are ensured again before the driver next uses it. */
  forget(client: ClientBase): void {
    this.#ensured.delete(client);
  }
}
