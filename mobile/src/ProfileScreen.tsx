/**
 * Account profile editor — a full-screen page (not a bottom sheet), with two
 * tabs: "Profile" (name, age, contact, home — what every rider needs) and
 * "Driver" (license, car details — only relevant if you drive).
 *
 * The home saved here prefills the add-event form and follows the account across
 * devices. Name/contact details are shown to people you carpool with so they can
 * coordinate and recognize you.
 */

import * as ImagePicker from 'expo-image-picker';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

import { geocode, GeocodeResult, getProfile, updateProfile } from './api';
import { Profile } from './types';

type Tab = 'profile' | 'driver' | 'preferences';

// Preset avatar choices shown on the one-time picker (and re-openable later
// via "Change") — a real uploaded photo always takes priority over these
// wherever an avatar is shown (map pins, contact cards, etc.).
const AVATAR_EMOJIS = ['😀', '😎', '🤓', '🥳', '👩', '🧑'];

export function ProfileScreen({
  owner,
  username,
  required = false,
  onClose,
  onSaved,
  onDeleteAccount,
}: {
  owner: string;
  username: string;
  // When true, a phone number is mandatory and the screen can't be dismissed
  // without saving one — used before a user's first event.
  required?: boolean;
  onClose: () => void;
  onSaved: (p: Profile) => void;
  // Permanently delete the account (and all its events) — already confirmed
  // by the time this is called; the caller handles logging out afterward.
  onDeleteAccount: () => Promise<void>;
}) {
  const [tab, setTab] = useState<Tab>('profile');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [age, setAge] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [license, setLicense] = useState('');
  const [carMake, setCarMake] = useState('');
  const [carModel, setCarModel] = useState('');
  const [carColor, setCarColor] = useState('');
  const [carPlate, setCarPlate] = useState('');
  const [photo, setPhoto] = useState<string | null>(null); // base64, no data: prefix
  const [home, setHome] = useState<{ lat: number; lng: number; label: string } | null>(null);
  const [homeQuery, setHomeQuery] = useState('');
  const [homeResults, setHomeResults] = useState<GeocodeResult[]>([]);
  const [bio, setBio] = useState('');
  const [neighborhood, setNeighborhood] = useState('');
  // Preference: does redeeming YOUR invite code (as a driver) auto-accept
  // the resulting request, or leave it as a normal pending ask you decide
  // on? Saved immediately on toggle (not batched with the rest of the
  // form) since it has nothing to do with required-field validation.
  const [autoAcceptInvites, setAutoAcceptInvites] = useState(true);
  const [savingPref, setSavingPref] = useState(false);
  // Which required fields failed the last save attempt — drives a red
  // outline on each, same pattern as the new-event form's field errors.
  const [missingFields, setMissingFields] = useState<Set<string>>(new Set());
  // Once an address is set, the search bar flips to a green "confirmed" bar
  // (tap to search again) — same pattern as Home/Destination in AddTripForm.
  const [editingHome, setEditingHome] = useState(false);

  // Which role(s) this account is set up for — chosen once via the full-screen
  // picker below, before the first save. Null on both means "never chosen
  // yet," which is what makes the picker show. `pickRider`/`pickDriver` are
  // the picker's own in-progress selection (seeded from the saved values when
  // reopening it to change a prior choice).
  const [wantsRider, setWantsRider] = useState<boolean | null>(null);
  const [wantsDriver, setWantsDriver] = useState<boolean | null>(null);
  const [showRolePicker, setShowRolePicker] = useState(false);
  const [pickRider, setPickRider] = useState(false);
  const [pickDriver, setPickDriver] = useState(false);

  // Preset avatar, chosen once via a picker shown right after the rider/
  // driver picker (before the first profile save) — see `AVATAR_EMOJIS`.
  // Null means "never chosen," which is what makes the picker show.
  const [avatarEmoji, setAvatarEmoji] = useState<string | null>(null);
  const [showAvatarPicker, setShowAvatarPicker] = useState(false);
  const [pickAvatar, setPickAvatar] = useState<string | null>(null);

  function openRolePicker() {
    setPickRider(!!wantsRider);
    setPickDriver(!!wantsDriver);
    setShowRolePicker(true);
  }
  async function continueFromRolePicker() {
    setWantsRider(pickRider);
    setWantsDriver(pickDriver);
    setShowRolePicker(false);
    if (tab === 'driver' && !pickDriver) setTab('profile');
    try {
      await updateProfile(owner, { wants_rider: pickRider, wants_driver: pickDriver });
    } catch {
      // Best-effort — if this fails the picker simply reappears next visit,
      // which is harmless (it'll just ask again, not lose any other data).
    }
    // Right after choosing a role for the first time, also ask for an avatar
    // if one's never been picked — before landing on the full profile form.
    if (avatarEmoji == null) {
      setPickAvatar(null);
      setShowAvatarPicker(true);
    }
  }

  function openAvatarPicker() {
    setPickAvatar(avatarEmoji);
    setShowAvatarPicker(true);
  }
  async function continueFromAvatarPicker() {
    setAvatarEmoji(pickAvatar);
    setShowAvatarPicker(false);
    try {
      await updateProfile(owner, { avatar_emoji: pickAvatar });
    } catch {
      // Best-effort, same reasoning as the role picker above.
    }
  }

  useEffect(() => {
    getProfile(owner)
      .then((p) => {
        setFirstName(p.first_name ?? '');
        setLastName(p.last_name ?? '');
        setAge(p.age != null ? String(p.age) : '');
        setPhone(p.phone ?? '');
        setEmail(p.email ?? '');
        setLicense(p.license ?? '');
        setCarMake(p.car_make ?? '');
        setCarModel(p.car_model ?? '');
        setCarColor(p.car_color ?? '');
        setCarPlate(p.car_plate ?? '');
        setPhoto(p.photo_base64 ?? null);
        setBio(p.bio ?? '');
        setNeighborhood(p.neighborhood ?? '');
        setAutoAcceptInvites(p.auto_accept_invites);
        if (p.home_lat != null && p.home_lng != null) {
          setHome({ lat: p.home_lat, lng: p.home_lng, label: p.home_label ?? 'Saved home' });
        }
        setWantsRider(p.wants_rider);
        setWantsDriver(p.wants_driver);
        setAvatarEmoji(p.avatar_emoji);
        if (p.wants_rider == null && p.wants_driver == null) {
          setPickRider(false);
          setPickDriver(false);
          setShowRolePicker(true);
        } else if (p.avatar_emoji == null) {
          // An account that already picked a role before this feature
          // existed — ask for an avatar once, same as a brand-new account
          // does right after its own role picker.
          setPickAvatar(null);
          setShowAvatarPicker(true);
        }
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, [owner]);

  // Debounced home search.
  useEffect(() => {
    const q = homeQuery.trim();
    if (q.length < 3) {
      setHomeResults([]);
      return;
    }
    const h = setTimeout(() => geocode(q).then(setHomeResults).catch(() => setHomeResults([])), 400);
    return () => clearTimeout(h);
  }, [homeQuery]);

  function pickHome(r: GeocodeResult) {
    setHome({ lat: r.lat, lng: r.lng, label: r.label.split(',').slice(0, 2).join(',').trim() });
    setHomeQuery('');
    setHomeResults([]);
    setEditingHome(false);
  }

  async function pickPhoto() {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      setError('Photo library permission denied — enable it in Settings to set a photo.');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.3,
      base64: true,
    });
    if (result.canceled || !result.assets?.[0]?.base64) return;
    setPhoto(result.assets[0].base64);
  }

  async function toggleAutoAcceptInvites(next: boolean) {
    setAutoAcceptInvites(next);   // optimistic — a toggle should feel instant
    setSavingPref(true);
    try {
      await updateProfile(owner, { auto_accept_invites: next });
    } catch (e) {
      setAutoAcceptInvites(!next);  // failed — revert
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingPref(false);
    }
  }

  async function save() {
    // Everything on the Profile tab is required (it's what makes you reachable
    // and recognizable as a rider) except Neighborhood, which is just color.
    const missing = new Set<string>();
    if (!firstName.trim()) missing.add('firstName');
    if (!lastName.trim()) missing.add('lastName');
    if (!age.trim()) missing.add('age');
    if (!phone.trim()) missing.add('phone');
    if (!email.trim()) missing.add('email');
    if (!home) missing.add('home');
    if (!bio.trim()) missing.add('bio');
    if (missing.size > 0) {
      setMissingFields(missing);
      setTab('profile');
      setError('Fill in required profile fields.');
      return;
    }
    const ageNum = Number(age.trim());
    if (!Number.isInteger(ageNum) || ageNum < 0 || ageNum > 120) {
      setTab('profile');
      setMissingFields(new Set(['age']));
      setError('Age must be a whole number between 0 and 120.');
      return;
    }
    // Driver info is only required once the account is set up to drive —
    // previously this had NO validation at all, so saving the Profile tab
    // closed the whole screen without ever surfacing the Driver tab, even
    // for a brand-new driver account with no car info on file yet. Checked
    // AFTER profile fields pass, so a driver's first save routes them
    // straight to the Driver tab instead of out of the screen.
    if (wantsDriver) {
      const driverMissing = new Set<string>();
      if (!license.trim()) driverMissing.add('license');
      if (!carMake.trim()) driverMissing.add('carMake');
      if (!carModel.trim()) driverMissing.add('carModel');
      if (!carColor.trim()) driverMissing.add('carColor');
      if (!carPlate.trim()) driverMissing.add('carPlate');
      if (driverMissing.size > 0) {
        setMissingFields(driverMissing);
        setTab('driver');
        setError('Add your license and car details so riders can recognize you.');
        return;
      }
    }
    setMissingFields(new Set());
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const p = await updateProfile(owner, {
        first_name: firstName.trim() || null,
        last_name: lastName.trim() || null,
        age: ageNum,
        phone: phone.trim() || null,
        email: email.trim() || null,
        license: license.trim() || null,
        car_make: carMake.trim() || null,
        car_model: carModel.trim() || null,
        car_color: carColor.trim() || null,
        car_plate: carPlate.trim() || null,
        photo_base64: photo,
        avatar_emoji: avatarEmoji,
        home_lat: home?.lat ?? null,
        home_lng: home?.lng ?? null,
        home_label: home?.label ?? null,
        bio: bio.trim() || null,
        neighborhood: neighborhood.trim() || null,
        wants_rider: wantsRider,
        wants_driver: wantsDriver,
      });
      onSaved(p);
      // Show a brief "Saved ✓" confirmation before closing.
      setSaving(false);
      setSaved(true);
      setTimeout(onClose, 750);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  }

  const mustFillPhone = required && !phone.trim();

  function tryClose() {
    if (mustFillPhone) {
      Alert.alert('Phone number required', 'Add a phone number so co-riders/drivers can reach you, then save to continue.');
      return;
    }
    onClose();
  }

  function confirmDeleteAccount() {
    Alert.alert(
      'Delete your account?',
      'This permanently deletes your account and every event you’ve posted. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete account',
          style: 'destructive',
          onPress: () => {
            Alert.alert(
              'Are you absolutely sure?',
              `Last chance — "${username}" and all of its data will be gone for good.`,
              [
                { text: 'Keep my account', style: 'cancel' },
                { text: 'Yes, delete it', style: 'destructive', onPress: () => { onDeleteAccount(); } },
              ],
            );
          },
        },
      ],
    );
  }

  if (!loading && showRolePicker) {
    const canContinue = pickRider || pickDriver;
    return (
      <Modal visible animationType="slide">
        <View style={styles.screen}>
          <View style={styles.rolePickerCenter}>
            <Text style={[styles.title, styles.centerText]}>How will you use Carpool?</Text>
            <Text style={[styles.hint, styles.centerText]}>Pick one or both — you can change this later.</Text>
            <View style={styles.roleRow}>
              <Pressable
                onPress={() => setPickRider((v) => !v)}
                style={[styles.roleCircle, pickRider && styles.roleCircleOn]}
              >
                <Text style={styles.roleCircleIcon}>🧍</Text>
                <Text style={[styles.roleCircleLabel, pickRider && styles.roleCircleLabelOn]}>Rider</Text>
                {pickRider && <Text style={styles.roleCircleCheck}>✓</Text>}
              </Pressable>
              <Pressable
                onPress={() => setPickDriver((v) => !v)}
                style={[styles.roleCircle, pickDriver && styles.roleCircleOn]}
              >
                <Text style={styles.roleCircleIcon}>🚗</Text>
                <Text style={[styles.roleCircleLabel, pickDriver && styles.roleCircleLabelOn]}>Driver</Text>
                {pickDriver && <Text style={styles.roleCircleCheck}>✓</Text>}
              </Pressable>
            </View>
            <Pressable
              onPress={continueFromRolePicker}
              disabled={!canContinue}
              style={[styles.saveBtn, styles.continueBtn, !canContinue && { opacity: 0.4 }]}
            >
              <Text style={styles.saveText}>Continue</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    );
  }

  if (!loading && showAvatarPicker) {
    const canContinue = pickAvatar != null || photo != null;
    return (
      <Modal visible animationType="slide">
        <View style={styles.screen}>
          <View style={styles.rolePickerCenter}>
            <Text style={[styles.title, styles.centerText]}>Pick an avatar</Text>
            <Text style={[styles.hint, styles.centerText]}>
              This is how you'll show up on the map and to carpool partners. You can change it later.
            </Text>
            <View style={styles.avatarPreviewCircle}>
              {photo ? (
                <Image source={{ uri: `data:image/jpeg;base64,${photo}` }} style={styles.avatarPreviewPhoto} />
              ) : (
                <Text style={styles.avatarPreviewEmoji}>{pickAvatar ?? '🙂'}</Text>
              )}
            </View>
            <View style={styles.avatarGrid}>
              {AVATAR_EMOJIS.map((e) => (
                <Pressable
                  key={e}
                  onPress={() => { setPickAvatar(e); setPhoto(null); }}
                  style={[styles.avatarOption, pickAvatar === e && !photo && styles.avatarOptionOn]}
                >
                  <Text style={styles.avatarOptionEmoji}>{e}</Text>
                </Pressable>
              ))}
            </View>
            <Pressable onPress={pickPhoto} style={styles.photoBtn}>
              <Text style={styles.photoBtnText}>{photo ? 'Change your own photo' : 'Or upload your own photo'}</Text>
            </Pressable>
            <Pressable
              onPress={continueFromAvatarPicker}
              disabled={!canContinue}
              style={[styles.saveBtn, styles.continueBtn, !canContinue && { opacity: 0.4 }]}
            >
              <Text style={styles.saveText}>Continue</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    );
  }

  return (
    <Modal visible animationType="slide" onRequestClose={tryClose}>
      <View style={styles.screen}>
        <View style={styles.handleRow}>
          <Text style={styles.title}>{username}'s profile</Text>
          <Pressable onPress={tryClose} hitSlop={10} style={styles.closeBtn}>
            <Text style={styles.closeIcon}>✕</Text>
          </Pressable>
        </View>

        <Pressable onPress={openRolePicker} hitSlop={6} style={styles.roleSummary}>
          <Text style={styles.roleSummaryText}>
            {[wantsRider && '🧍 Rider', wantsDriver && '🚗 Driver'].filter(Boolean).join(' · ') || 'Choose your role(s)'}
          </Text>
          <Text style={styles.roleSummaryEdit}>Change</Text>
        </Pressable>

        <View style={styles.tabRow}>
          <Pressable onPress={() => setTab('profile')} style={[styles.tab, tab === 'profile' && styles.tabActive]}>
            <Text style={[styles.tabText, tab === 'profile' && styles.tabTextActive]}>👤 Profile</Text>
          </Pressable>
          {wantsDriver && (
            <Pressable onPress={() => setTab('driver')} style={[styles.tab, tab === 'driver' && styles.tabActive]}>
              <Text style={[styles.tabText, tab === 'driver' && styles.tabTextActive]}>🚗 Driver</Text>
            </Pressable>
          )}
          <Pressable onPress={() => setTab('preferences')} style={[styles.tab, tab === 'preferences' && styles.tabActive]}>
            <Text style={[styles.tabText, tab === 'preferences' && styles.tabTextActive]}>⚙ Preferences</Text>
          </Pressable>
        </View>

        {loading ? (
          <ActivityIndicator style={{ marginTop: 24 }} />
        ) : (
          <>
            <ScrollView contentContainerStyle={{ paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
              {tab === 'profile' ? (
                <>
                  <Text style={styles.hint}>
                    {required
                      ? 'Add a phone number before your first event, so carpool partners can reach you. Your name helps them recognize you too.'
                      : 'Shared with people you carpool with so they know who to look for and how to reach you.'}
                  </Text>

                  <View style={styles.photoRow}>
                    <Pressable onPress={openAvatarPicker}>
                      {photo ? (
                        <Image source={{ uri: `data:image/jpeg;base64,${photo}` }} style={styles.photo} />
                      ) : (
                        <View style={[styles.photo, styles.photoPlaceholder]}>
                          <Text style={styles.photoPlaceholderText}>{avatarEmoji ?? '🙂'}</Text>
                        </View>
                      )}
                    </Pressable>
                    <Pressable onPress={openAvatarPicker} style={styles.photoBtn}>
                      <Text style={styles.photoBtnText}>{photo ? 'Change avatar' : 'Choose avatar'}</Text>
                    </Pressable>
                  </View>

                  <Text style={styles.label}>First name</Text>
                  <TextInput style={[styles.input, missingFields.has('firstName') && styles.fieldInvalid]}
                    value={firstName} onChangeText={setFirstName} placeholder="Jordan" autoCapitalize="words" />

                  <Text style={styles.label}>Last name</Text>
                  <TextInput style={[styles.input, missingFields.has('lastName') && styles.fieldInvalid]}
                    value={lastName} onChangeText={setLastName} placeholder="Lee" autoCapitalize="words" />

                  <Text style={styles.label}>Age</Text>
                  <TextInput style={[styles.input, missingFields.has('age') && styles.fieldInvalid]}
                    value={age} onChangeText={setAge} placeholder="e.g. 41" keyboardType="number-pad" />

                  <Text style={styles.label}>Phone{required ? ' (required)' : ''}</Text>
                  <TextInput style={[styles.input, missingFields.has('phone') && styles.fieldInvalid]}
                    value={phone} onChangeText={setPhone} placeholder="555-0100" keyboardType="phone-pad" />

                  <Text style={styles.label}>Email</Text>
                  <TextInput style={[styles.input, missingFields.has('email') && styles.fieldInvalid]}
                    value={email} onChangeText={setEmail} placeholder="you@example.com" autoCapitalize="none" keyboardType="email-address" />

                  <Text style={styles.label}>🏠 Home address</Text>
                  {home && !editingHome ? (
                    <Pressable onPress={() => setEditingHome(true)} style={styles.addressConfirmed}>
                      <Text style={styles.addressConfirmedText} numberOfLines={1}>🏠 {home.label}</Text>
                      <Text style={styles.addressEditHint}>Tap to edit</Text>
                    </Pressable>
                  ) : (
                    <>
                      <TextInput style={[styles.input, missingFields.has('home') && styles.fieldInvalid]}
                        value={homeQuery} onChangeText={setHomeQuery} placeholder="Search your home address…" />
                      {homeResults.map((r, i) => (
                        <Pressable key={`hp${i}`} onPress={() => pickHome(r)} style={styles.geoRow}>
                          <Text style={styles.geoText} numberOfLines={1}>📍 {r.label}</Text>
                        </Pressable>
                      ))}
                    </>
                  )}

                  <Text style={styles.label}>Neighborhood (optional)</Text>
                  <TextInput style={styles.input} value={neighborhood} onChangeText={setNeighborhood}
                    placeholder="e.g. Noe Valley" autoCapitalize="words" />

                  <Text style={styles.label}>Bio</Text>
                  <TextInput
                    style={[styles.input, styles.bioInput, missingFields.has('bio') && styles.fieldInvalid]}
                    value={bio} onChangeText={setBio}
                    placeholder="A line or two about you — shown to people you carpool with."
                    multiline numberOfLines={3}
                  />

                  {/* Always available, even before the profile is complete —
                      someone stuck on a half-filled mandatory setup screen
                      (e.g. wrong account, changed their mind) shouldn't be
                      trapped with no way out except finishing the form. */}
                  <Pressable onPress={confirmDeleteAccount} style={styles.dangerBtn}>
                    <Text style={styles.dangerBtnText}>Delete my account</Text>
                  </Pressable>
                </>
              ) : tab === 'driver' ? (
                <>
                  <Text style={styles.hint}>
                    Required since you're set up as a driver — shown to riders deciding whether to ask you.
                  </Text>

                  <Text style={styles.label}>Driver's license</Text>
                  <TextInput style={[styles.input, missingFields.has('license') && styles.fieldInvalid]}
                    value={license} onChangeText={setLicense}
                    placeholder="License #" autoCapitalize="characters" />

                  <Text style={[styles.label, { marginTop: 18 }]}>Car</Text>
                  <View style={styles.carRow}>
                    <TextInput style={[styles.input, styles.carInput, missingFields.has('carMake') && styles.fieldInvalid]}
                      value={carMake} onChangeText={setCarMake}
                      placeholder="Make (Honda)" autoCapitalize="words" />
                    <TextInput style={[styles.input, styles.carInput, missingFields.has('carModel') && styles.fieldInvalid]}
                      value={carModel} onChangeText={setCarModel}
                      placeholder="Model (Civic)" autoCapitalize="words" />
                  </View>
                  <View style={[styles.carRow, { marginTop: 8 }]}>
                    <TextInput style={[styles.input, styles.carInput, missingFields.has('carColor') && styles.fieldInvalid]}
                      value={carColor} onChangeText={setCarColor}
                      placeholder="Color (Blue)" autoCapitalize="words" />
                    <TextInput style={[styles.input, styles.carInput, missingFields.has('carPlate') && styles.fieldInvalid]}
                      value={carPlate} onChangeText={setCarPlate}
                      placeholder="Plate #" autoCapitalize="characters" />
                  </View>
                </>
              ) : (
                <>
                  <Text style={styles.hint}>Settings that change how the app behaves for you.</Text>

                  <View style={styles.prefRow}>
                    <View style={{ flex: 1, marginRight: 12 }}>
                      <Text style={styles.prefLabel}>Auto-accept invite code redemptions</Text>
                      <Text style={styles.prefSub}>
                        When someone redeems your invite code, confirm them as a rider right away — no
                        separate accept step. Turn off to review each one first, like a normal ride request.
                      </Text>
                    </View>
                    <Switch value={autoAcceptInvites} onValueChange={toggleAutoAcceptInvites} disabled={savingPref} />
                  </View>
                </>
              )}

              {error && <Text style={styles.error}>{error}</Text>}
            </ScrollView>

            <Pressable
              onPress={save}
              disabled={saving || saved}
              style={[styles.saveBtn, saved && styles.savedBtn, (saving || saved) && { opacity: 0.85 }]}
            >
              <Text style={styles.saveText}>
                {saved ? 'Saved ✓' : saving ? 'Saving…' : 'Save profile'}
              </Text>
            </Pressable>
          </>
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 20, paddingTop: 56, paddingBottom: 16 },
  handleRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12,
  },
  title: { fontSize: 20, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111' },
  closeBtn: {
    width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center',
    backgroundColor: '#f1f5f9',
  },
  closeIcon: { fontSize: 16, color: '#475569', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  tabRow: {
    flexDirection: 'row', backgroundColor: '#f1f5f9', borderRadius: 10, padding: 4, marginBottom: 14, gap: 4,
  },
  tab: { flex: 1, paddingVertical: 9, borderRadius: 8, alignItems: 'center' },
  tabActive: { backgroundColor: '#fff', shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 3, elevation: 1 },
  tabText: { fontSize: 14, fontFamily: 'Nunito_600SemiBold', fontWeight: '600', color: '#64748b' },
  tabTextActive: { color: '#111' },
  hint: { fontSize: 13, color: '#64748b', marginBottom: 6 },
  rolePickerCenter: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  centerText: { textAlign: 'center' },
  roleRow: { flexDirection: 'row', gap: 20, marginTop: 24, marginBottom: 28 },
  roleCircle: {
    width: 120, height: 120, borderRadius: 18, borderWidth: 2, borderColor: '#d1d5db',
    backgroundColor: '#f9fafb', alignItems: 'center', justifyContent: 'center', gap: 8,
  },
  roleCircleOn: { borderColor: '#16a34a', backgroundColor: '#f0fdf4' },
  roleCircleIcon: { fontSize: 36 },
  roleCircleLabel: { fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#475569' },
  roleCircleLabelOn: { color: '#15803d' },
  roleCircleCheck: {
    position: 'absolute', top: 8, right: 10, fontSize: 16, color: '#16a34a',
    fontFamily: 'Nunito_800ExtraBold', fontWeight: '800',
  },
  continueBtn: { width: 200, alignSelf: 'center' },
  avatarPreviewCircle: {
    width: 96, height: 96, borderRadius: 48, backgroundColor: '#f1f5f9',
    alignItems: 'center', justifyContent: 'center', marginTop: 20, marginBottom: 24, overflow: 'hidden',
  },
  avatarPreviewPhoto: { width: 96, height: 96 },
  avatarPreviewEmoji: { fontSize: 48 },
  avatarGrid: {
    flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 12, marginBottom: 20, maxWidth: 260,
  },
  avatarOption: {
    width: 60, height: 60, borderRadius: 16, borderWidth: 2, borderColor: '#d1d5db',
    backgroundColor: '#f9fafb', alignItems: 'center', justifyContent: 'center',
  },
  avatarOptionOn: { borderColor: '#3B6FF0', backgroundColor: '#eef2ff' },
  avatarOptionEmoji: { fontSize: 28 },
  roleSummary: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    backgroundColor: '#f1f5f9', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, marginBottom: 12,
  },
  roleSummaryText: { fontSize: 13, color: '#334155', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  roleSummaryEdit: { fontSize: 13, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  label: { fontSize: 13, fontFamily: 'Nunito_600SemiBold', fontWeight: '600', color: '#475569', marginTop: 14, marginBottom: 6 },
  input: {
    borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, paddingHorizontal: 12,
    paddingVertical: 11, fontSize: 15, color: '#111',
  },
  fieldInvalid: { borderColor: '#dc2626', borderWidth: 1.5 },
  bioInput: { minHeight: 72, textAlignVertical: 'top' },
  photoRow: { flexDirection: 'row', alignItems: 'center', gap: 14, marginTop: 8 },
  photo: { width: 64, height: 64, borderRadius: 32 },
  photoPlaceholder: { backgroundColor: '#f1f5f9', alignItems: 'center', justifyContent: 'center' },
  photoPlaceholderText: { fontSize: 28 },
  photoBtn: {
    borderWidth: 1, borderColor: '#3B6FF0', borderRadius: 10, paddingHorizontal: 14, paddingVertical: 10,
  },
  photoBtnText: { color: '#3B6FF0', fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  carRow: { flexDirection: 'row', gap: 10 },
  carInput: { flex: 1 },
  addressConfirmed: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    borderWidth: 1, borderColor: '#86efac', backgroundColor: '#f0fdf4',
    borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11,
  },
  addressConfirmedText: { flex: 1, fontSize: 15, color: '#15803d', fontFamily: 'Nunito_700Bold', fontWeight: '700', marginRight: 8 },
  addressEditHint: { fontSize: 12, color: '#16a34a', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  geoRow: { paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#f1f5f9' },
  geoText: { fontSize: 14, color: '#334155' },
  error: { color: '#b91c1c', fontSize: 13, marginTop: 12 },
  dangerBtn: {
    marginTop: 28, borderWidth: 1, borderColor: '#fecaca', backgroundColor: '#fef2f2', borderRadius: 10,
    paddingVertical: 12, alignItems: 'center',
  },
  dangerBtnText: { color: '#b91c1c', fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  prefRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  prefLabel: { fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#111' },
  prefSub: { fontSize: 12, color: '#64748b', marginTop: 4, lineHeight: 17 },
  saveBtn: {
    marginTop: 12, backgroundColor: '#3B6FF0', borderRadius: 10, paddingVertical: 14, alignItems: 'center',
  },
  savedBtn: { backgroundColor: '#16a34a' },
  saveText: { color: '#fff', fontSize: 16, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
});
