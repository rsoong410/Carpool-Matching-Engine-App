/**
 * Friends tab — a bidirectional relationship, invited via code/link like
 * everything else in the app. No carpool logic keys off friendship directly;
 * it's a faster way to find someone to invite to a group or event than
 * typing/sharing a raw code (see src/types.ts's Friend doc comment).
 */

import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';

import { Friend } from './types';

export function FriendsTab({
  friends,
  loading,
  onInvite,
  onRedeem,
  onRemove,
}: {
  friends: Friend[];
  loading: boolean;
  onInvite: () => Promise<string>;
  onRedeem: (code: string) => Promise<void>;
  onRemove: (owner: string) => Promise<void>;
}) {
  const [inviting, setInviting] = useState(false);
  const [mintedCode, setMintedCode] = useState<string | null>(null);
  const [addCode, setAddCode] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function invite() {
    setInviting(true);
    setError(null);
    try {
      const code = await onInvite();
      setMintedCode(code);
      try {
        await Share.share({ message: `Add me as a friend on Carpool! Open the app, go to Friends, and enter: ${code}` });
      } catch {
        /* user dismissed the share sheet — the code is still shown below */
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setInviting(false);
    }
  }

  async function redeem() {
    const code = addCode.trim();
    if (!code) return;
    setRedeeming(true);
    setError(null);
    try {
      await onRedeem(code);
      setAddCode('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRedeeming(false);
    }
  }

  function confirmRemove(f: Friend) {
    Alert.alert(
      `Remove ${f.username ?? 'this friend'}?`,
      'You can always add them again with a new code.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Remove', style: 'destructive', onPress: () => onRemove(f.owner) },
      ],
    );
  }

  return (
    <View style={styles.screen}>
      <Text style={styles.title}>Friends</Text>

      <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
        <Text style={styles.sectionLabel}>{friends.length > 0 ? `${friends.length} friend${friends.length === 1 ? '' : 's'}` : 'Your friends'}</Text>
        {loading ? (
          <ActivityIndicator style={{ marginTop: 20 }} />
        ) : friends.length === 0 ? (
          <Text style={styles.empty}>No friends yet — invite someone below.</Text>
        ) : (
          friends.map((f) => (
            <View key={f.owner} style={styles.row}>
              <Text style={styles.name} numberOfLines={1}>{f.username ?? 'Someone'}</Text>
              <Pressable onPress={() => confirmRemove(f)} hitSlop={8}>
                <Text style={styles.remove}>Remove</Text>
              </Pressable>
            </View>
          ))
        )}

        <Pressable onPress={invite} disabled={inviting} style={[styles.inviteBtn, { marginTop: 14 }, inviting && { opacity: 0.6 }]}>
          <Text style={styles.inviteBtnText}>{inviting ? 'Creating…' : '+ Invite a friend'}</Text>
        </Pressable>
        {mintedCode && (
          <View style={styles.mintedBox}>
            <Text style={styles.mintedLabel}>Your invite code</Text>
            <Text style={styles.mintedCode}>{mintedCode}</Text>
          </View>
        )}

        <Text style={styles.sectionLabel}>Have a code?</Text>
        <View style={styles.addRow}>
          <TextInput
            style={styles.addInput}
            placeholder="e.g. AB23CD"
            value={addCode}
            onChangeText={setAddCode}
            autoCapitalize="characters"
            autoCorrect={false}
            maxLength={6}
          />
          <Pressable onPress={redeem} disabled={redeeming || !addCode.trim()} style={[styles.addBtn, (redeeming || !addCode.trim()) && { opacity: 0.5 }]}>
            <Text style={styles.addBtnText}>{redeeming ? '…' : 'Add'}</Text>
          </Pressable>
        </View>
        {error && <Text style={styles.error}>{error}</Text>}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 16 },
  title: { fontSize: 22, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', marginBottom: 12 },
  inviteBtn: { backgroundColor: '#3B6FF0', borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  inviteBtnText: { color: '#fff', fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  mintedBox: { marginTop: 10, backgroundColor: '#eef2ff', borderRadius: 10, padding: 12, alignItems: 'center' },
  mintedLabel: { fontSize: 12, color: '#4338ca', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  mintedCode: { fontSize: 22, letterSpacing: 3, color: '#312e81', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', marginTop: 4 },
  sectionLabel: {
    fontSize: 12, color: '#94a3b8', fontFamily: 'Nunito_700Bold', fontWeight: '700',
    textTransform: 'uppercase', letterSpacing: 0.5, marginTop: 20, marginBottom: 8,
  },
  addRow: { flexDirection: 'row', gap: 8 },
  addInput: {
    flex: 1, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15, textTransform: 'uppercase',
  },
  addBtn: { backgroundColor: '#0f172a', borderRadius: 10, paddingHorizontal: 18, justifyContent: 'center' },
  addBtnText: { color: '#fff', fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  error: { color: '#dc2626', fontSize: 13, marginTop: 8 },
  empty: { textAlign: 'center', color: '#94a3b8', marginTop: 24, fontSize: 14 },
  row: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  name: { fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a', flex: 1 },
  remove: { fontSize: 13, color: '#dc2626', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
});
