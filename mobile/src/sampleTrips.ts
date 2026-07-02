/**
 * The same five fake trips as the backend's scripts/sample_data.py, so the app
 * has something real to send before we build trip-entry forms.
 *
 * Expected match result (with the default Haversine router): the Garcias carry
 * the Lees, the Patels carry the Okonkwos, and the soccer-bound Smiths come back
 * unmatched.
 */

import { Trip } from './types';

// Shared destinations.
const SCHOOL = { lat: 37.7849, lng: -122.4094, label: 'Lincoln Elementary' };
const SOCCER = { lat: 37.8044, lng: -122.2712, label: 'Eastside Soccer Complex' };

// Build an ISO datetime for 2026-06-23 at HH:MM (matches the backend fixtures).
const t = (h: number, m: number) =>
  `2026-06-23T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;

const win = (h1: number, m1: number, h2: number, m2: number) => ({
  earliest: t(h1, m1),
  latest: t(h2, m2),
});

export const SAMPLE_TRIPS: Trip[] = [
  {
    id: 'd1', family: 'The Garcias', role: 'driver',
    origin: { lat: 37.7649, lng: -122.4294, label: 'Garcia home' },
    destination: SCHOOL,
    pickup: win(7, 30, 7, 50), arrival: win(8, 0, 8, 20), seats: 3,
  },
  {
    id: 'd2', family: 'The Patels', role: 'driver',
    origin: { lat: 37.76, lng: -122.41, label: 'Patel home' },
    destination: SCHOOL,
    pickup: win(7, 40, 7, 55), arrival: win(8, 5, 8, 15), seats: 2,
  },
  {
    id: 'r1', family: 'The Lees', role: 'rider',
    origin: { lat: 37.767, lng: -122.425, label: 'Lee home' },
    destination: SCHOOL,
    pickup: win(7, 35, 7, 55), arrival: win(8, 0, 8, 20), seats: 1,
  },
  {
    id: 'r2', family: 'The Okonkwos', role: 'rider',
    origin: { lat: 37.762, lng: -122.415, label: 'Okonkwo home' },
    destination: SCHOOL,
    pickup: win(7, 40, 8, 0), arrival: win(8, 5, 8, 20), seats: 2,
  },
  {
    id: 'r3', family: 'The Smiths', role: 'rider',
    origin: { lat: 37.8, lng: -122.28, label: 'Smith home' },
    destination: SOCCER,
    pickup: win(8, 30, 8, 55), arrival: win(9, 0, 9, 30), seats: 1,
  },
];
