/**
 * A global "who looks like what" registry: username -> profile photo/avatar,
 * collected once from everything the app has already fetched (event contacts,
 * request contacts, your own profile) and provided via context.
 *
 * Why: every map used to receive photo/avatar lookups keyed by TRIP id,
 * hand-assembled per screen — and each screen only knew about the contacts
 * its own data happened to carry, so the same person's pin showed their real
 * avatar on one map and the generic fallback on another. Trips always carry
 * the person's username (`trip.family`), so keying appearance by USERNAME
 * once, globally, lets CarpoolMap resolve every pin itself no matter which
 * screen builds it. Per-map tripId lookups still win when present (e.g. the
 * "You" pin before login has any contacts).
 */

import { createContext } from 'react';

export interface PeopleLooks {
  photos: Record<string, string>;   // username -> raw base64 JPEG
  avatars: Record<string, string>;  // username -> chosen avatar emoji
}

export const EMPTY_LOOKS: PeopleLooks = { photos: {}, avatars: {} };

export const PeopleContext = createContext<PeopleLooks>(EMPTY_LOOKS);
