/**
 * A deep, plain copy of a value for the relay: MobX `toJS` leaves a plain root as it is, with
 * observable proxies nested inside, which structured clone (the relay's transport) refuses.
 * JSON keeps what the mirror schemas carry: functions and `undefined` fields go, and a
 * non-finite number becomes null (the display maps "never" to null before this).
 */
export function plainJson<T>(value: T): T {
  if (value === null || value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}
