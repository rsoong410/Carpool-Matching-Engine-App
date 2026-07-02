/**
 * Preset choices for the trip-entry form.
 *
 * Real carpools converge on a handful of shared destinations (a school, a
 * practice field), so for now the form offers a short list rather than free
 * address entry. Address search / map-tap destinations can come later.
 */

import { Location } from './types';

export const DESTINATIONS: Location[] = [
  { lat: 37.7849, lng: -122.4094, label: 'Lincoln Elementary' },
  { lat: 37.8044, lng: -122.2712, label: 'Eastside Soccer Complex' },
];
