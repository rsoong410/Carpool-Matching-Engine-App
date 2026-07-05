/**
 * Friends tab — a bidirectional relationship, invited via code/link like
 * everything else in the app. No carpool logic keys off friendship directly;
 * it's a faster way to find someone to invite to a group or event than
 * typing/sharing a raw code (see src/types.ts's Friend doc comment).
 */

import { useState } from 'react';
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';

import { Fab } from './Fab';
import { avatarColor } from './theme';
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
  // The FAB's two flows — small centered modals instead of inline inputs.
  const [inviteOpen, setInviteOpen] = useState(false);
  const [enterCodeOpen, setEnterCodeOpen] = useState(false);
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

  async function redeem(): Promise<boolean> {
    const code = addCode.trim();
    if (!code) return false;
    setRedeeming(true);
    setError(null);
    try {
      await onRedeem(code);
      setAddCode('');
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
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

      <ScrollView contentContainerStyle={{ paddingBottom: 90 }}>
        <Text style={styles.sectionLabel}>{friends.length > 0 ? `${friends.length} friend${friends.length === 1 ? '' : 's'}` : 'Your friends'}</Text>
        {loading ? (
          <ActivityIndicator style={{ marginTop: 20 }} />
        ) : friends.length === 0 ? (
          <Text style={styles.empty}>No friends yet — tap ＋ to invite someone or enter their code.</Text>
        ) : (
          friends.map((f) => {
            const name = f.username ?? 'Someone';
            return (
              <View key={f.owner} style={styles.friendCard}>
                <View style={[styles.avatarCircle, { backgroundColor: avatarColor(name) }]}>
                  <Text style={styles.avatarInitial}>{name[0].toUpperCase()}</Text>
                </View>
                <Text style={styles.friendName} numberOfLines={1}>{name}</Text>
                <Pressable onPress={() => confirmRemove(f)} hitSlop={8}>
                  <Text style={styles.remove}>Remove</Text>
                </Pressable>
              </View>
            );
          })
        )}
      </ScrollView>

      <Fab actions={[
        { icon: '✉️', label: 'Invite a friend', onPress: () => { setError(null); setInviteOpen(true); } },
        { icon: '🔑', label: 'Enter a code', onPress: () => { setError(null); setEnterCodeOpen(true); } },
      ]} />

      {inviteOpen && (
        <Modal visible transparent animationType="fade" onRequestClose={() => setInviteOpen(false)}>
          <Pressable style={styles.miniBackdrop} onPress={() => setInviteOpen(false)}>
            <Pressable style={styles.miniCard} onPress={() => {}}>
              <Text style={styles.miniTitle}>Invite a friend</Text>
              {mintedCode ? (
                <View style={styles.mintedBox}>
                  <Text style={styles.mintedLabel}>Share this code — one use</Text>
                  <Text style={styles.mintedCode}>{mintedCode}</Text>
                </View>
              ) : (
                <Text style={styles.miniBody}>
                  Mint a one-time code your friend enters on their own Friends tab.
                </Text>
              )}
              {error && <Text style={styles.error}>{error}</Text>}
              <Pressable onPress={invite} disabled={inviting} style={[styles.miniBtn, inviting && { opacity: 0.6 }]}>
                <Text style={styles.miniBtnText}>
                  {inviting ? 'Creating…' : mintedCode ? 'Mint another code' : 'Create invite code'}
                </Text>
              </Pressable>
            </Pressable>
          </Pressable>
        </Modal>
      )}
      {enterCodeOpen && (
        <Modal visible transparent animationType="fade" onRequestClose={() => setEnterCodeOpen(false)}>
          <Pressable style={styles.miniBackdrop} onPress={() => setEnterCodeOpen(false)}>
            <Pressable style={styles.miniCard} onPress={() => {}}>
              <Text style={styles.miniTitle}>Enter a friend's code</Text>
              <TextInput
                style={[styles.miniInput, { textTransform: 'uppercase' }]}
                placeholder="e.g. AB23CD"
                value={addCode}
                onChangeText={setAddCode}
                autoCapitalize="characters"
                autoCorrect={false}
                maxLength={6}
                autoFocus
              />
              {error && <Text style={styles.error}>{error}</Text>}
              <Pressable
                onPress={async () => { if (await redeem()) setEnterCodeOpen(false); }}
                disabled={redeeming || !addCode.trim()}
                style={[styles.miniBtn, (redeeming || !addCode.trim()) && { opacity: 0.5 }]}
              >
                <Text style={styles.miniBtnText}>{redeeming ? '…' : 'Add friend'}</Text>
              </Pressable>
            </Pressable>
          </Pressable>
        </Modal>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f7f8fc', paddingHorizontal: 16, paddingTop: 16 },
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
  friendCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: '#fff', borderRadius: 16, padding: 14, marginBottom: 10,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  friendName: { flex: 1, fontSize: 17, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#0f172a' },
  avatarCircle: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  avatarInitial: { color: '#fff', fontSize: 18, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  miniBackdrop: {
    flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', alignItems: 'center', justifyContent: 'center',
  },
  miniCard: { width: '84%', backgroundColor: '#fff', borderRadius: 18, padding: 18 },
  miniTitle: { fontSize: 17, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', marginBottom: 10 },
  miniBody: { fontSize: 14, color: '#475569', lineHeight: 20 },
  miniInput: {
    borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15,
  },
  miniBtn: {
    backgroundColor: '#3B6FF0', borderRadius: 12, paddingVertical: 12,
    alignItems: 'center', marginTop: 12,
  },
  miniBtnText: { color: '#fff', fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
});
