/**
 * Groups tab — a persistent group of people (e.g. one carpool circle of
 * families), invited via a REUSABLE code/link (unlike a friend/event
 * invite, joining a group never consumes its code). Post an event to a
 * group and every member can see/join it (built in a later phase); this
 * screen is just the group itself: create, join, view members, leave.
 */

import * as Clipboard from 'expo-clipboard';
import { useState } from 'react';
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';

import { EditParticipationModal } from './EditParticipationModal';
import { Fab } from './Fab';
import { GroupEventDetail } from './GroupEventDetail';
import { GroupEventForm } from './GroupEventForm';
import { avatarColor } from './theme';
import { ChatThread, Friend, Group, GroupEvent } from './types';

function GroupDetail({
  group,
  meId,
  onClose,
  onLeaveOrRemove,
  onOpenChat,
}: {
  group: Group;
  meId: string;
  onClose: () => void;
  onLeaveOrRemove: (memberOwner: string) => Promise<void>;
  onOpenChat: (thread: ChatThread, title: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const iAmOwner = group.owner === meId;
  async function share() {
    try {
      await Share.share({
        message: `Join "${group.name}" on Carpool! Open the app, go to Groups, and enter: ${group.invite_code}`,
      });
    } catch { /* dismissed */ }
  }
  function confirmLeave(memberOwner: string, isMe: boolean) {
    Alert.alert(
      isMe ? 'Leave this group?' : `Remove ${memberOwner}?`,
      isMe ? "You can rejoin later with the group's code." : 'They can rejoin later with the group\'s code.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: isMe ? 'Leave' : 'Remove', style: 'destructive', onPress: () => onLeaveOrRemove(memberOwner) },
      ],
    );
  }
  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        <View style={styles.handleRow}>
          <Text style={styles.title} numberOfLines={1}>{group.name}</Text>
          <Pressable onPress={onClose} hitSlop={10}>
            <Text style={styles.close}>Close</Text>
          </Pressable>
        </View>
        <View style={styles.mintedBox}>
          <Text style={styles.mintedLabel}>Invite code</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 4 }}>
            <Text style={styles.mintedCode}>{group.invite_code}</Text>
            <Pressable onPress={async () => { await Clipboard.setStringAsync(group.invite_code); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>
              <Text style={styles.linkText}>{copied ? 'Copied ✓' : 'Copy'}</Text>
            </Pressable>
            <Pressable onPress={share}>
              <Text style={styles.linkText}>Share</Text>
            </Pressable>
          </View>
        </View>
        <Pressable
          onPress={() => { onClose(); onOpenChat({ kind: 'group', groupId: group.id }, group.name); }}
          style={styles.groupChatBtn}
        >
          <Text style={styles.groupChatBtnText}>💬 Group chat</Text>
        </Pressable>
        <Text style={styles.sectionLabel}>{group.members.length} member{group.members.length === 1 ? '' : 's'}</Text>
        <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
          {group.members.map((m) => {
            const isMe = m.owner === meId;
            return (
              <View key={m.owner} style={styles.row}>
                <Text style={styles.name} numberOfLines={1}>
                  {isMe ? 'You' : m.username ?? 'Someone'}{m.role === 'owner' ? ' · owner' : ''}
                </Text>
                {(isMe || iAmOwner) && !(iAmOwner && isMe && group.members.length > 1) && (
                  <Pressable onPress={() => confirmLeave(m.owner, isMe)} hitSlop={8}>
                    <Text style={styles.remove}>{isMe ? 'Leave' : 'Remove'}</Text>
                  </Pressable>
                )}
              </View>
            );
          })}
        </ScrollView>
      </View>
    </Modal>
  );
}

export function GroupsTab({
  groups,
  loading,
  meId,
  onCreate,
  onRedeem,
  onLeaveOrRemove,
  friends = [],
  groupEvents,
  groupEventsLoading,
  onGroupEventChanged,
  onLeaveGroupEvent,
  onOpenChat,
}: {
  groups: Group[];
  loading: boolean;
  meId: string;
  onCreate: (name: string) => Promise<void>;
  onRedeem: (code: string) => Promise<void>;
  onLeaveOrRemove: (groupId: string, memberOwner: string) => Promise<void>;
  groupEvents: GroupEvent[];
  groupEventsLoading: boolean;
  // Created, joined, or edited — the parent refreshes its own list from the
  // returned event (it's already the full up-to-date object).
  // For the create flow's Share step (invite friends directly).
  friends?: Friend[];
  onGroupEventChanged: (ge: GroupEvent) => void;
  onLeaveGroupEvent: (groupEventId: string) => Promise<void>;
  onOpenChat: (thread: ChatThread, title: string) => void;
}) {
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [addCode, setAddCode] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<Group | null>(null);
  // Keep the open detail sheet's data live as `groups` refreshes (e.g. after
  // a member is removed) instead of it freezing on the snapshot from when it
  // was opened.
  const liveViewing = viewing ? groups.find((g) => g.id === viewing.id) ?? null : null;

  const [geForm, setGeForm] = useState<'create' | 'join' | null>(null);
  // The FAB's two flows — small centered modals instead of inline inputs.
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [joinGroupOpen, setJoinGroupOpen] = useState(false);
  const [viewingGe, setViewingGe] = useState<GroupEvent | null>(null);
  const [editingGe, setEditingGe] = useState<GroupEvent | null>(null);
  const liveViewingGe = viewingGe ? groupEvents.find((g) => g.id === viewingGe.id) ?? null : null;

  async function create() {
    const trimmed = name.trim();
    if (trimmed.length < 2) return;
    setCreating(true);
    setError(null);
    try {
      await onCreate(trimmed);
      setName('');
      setCreateGroupOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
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
      setJoinGroupOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRedeeming(false);
    }
  }

  return (
    <View style={styles.screen}>
      <Text style={styles.title}>Groups</Text>
      <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
        <Text style={styles.sectionLabel}>
          {groupEvents.length > 0 ? `${groupEvents.length} group event${groupEvents.length === 1 ? '' : 's'}` : 'Your group events'}
        </Text>
        {groupEventsLoading ? (
          <ActivityIndicator style={{ marginTop: 12 }} />
        ) : groupEvents.length === 0 ? (
          <Text style={styles.empty}>None yet — create one or join with a code below.</Text>
        ) : (
          groupEvents.map((ge) => (
            <Pressable key={ge.id} onPress={() => setViewingGe(ge)} style={styles.row}>
              <Text style={styles.name} numberOfLines={1}>{ge.title || ge.destination.label || 'Group event'}</Text>
              <Text style={styles.memberCount}>{ge.participants.length} joined ›</Text>
            </Pressable>
          ))
        )}
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
          <Pressable onPress={() => setGeForm('join')} style={[styles.inviteBtn, styles.inviteBtnOutline, { flex: 1 }]}>
            <Text style={[styles.inviteBtnText, styles.inviteBtnOutlineText]}>Join with code</Text>
          </Pressable>
          <Pressable onPress={() => setGeForm('create')} style={[styles.inviteBtn, { flex: 1 }]}>
            <Text style={styles.inviteBtnText}>+ New group event</Text>
          </Pressable>
        </View>

        <View style={styles.divider} />

        <Text style={styles.sectionLabel}>{groups.length > 0 ? `${groups.length} group${groups.length === 1 ? '' : 's'}` : 'Your groups'}</Text>
        {loading ? (
          <ActivityIndicator style={{ marginTop: 12 }} />
        ) : groups.length === 0 ? (
          <Text style={styles.empty}>No groups yet — tap ＋ to create one or join with a code.</Text>
        ) : (
          groups.map((g) => (
            <Pressable key={g.id} onPress={() => setViewing(g)} style={styles.groupCard}>
              <View style={[styles.avatarCircle, { backgroundColor: avatarColor(g.name) }]}>
                <Text style={styles.avatarInitial}>{(g.name[0] ?? '?').toUpperCase()}</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.groupCardName} numberOfLines={1}>{g.name}</Text>
                <Text style={styles.groupCardMeta}>
                  {g.members.length} member{g.members.length === 1 ? '' : 's'}
                </Text>
              </View>
              <Text style={styles.chev}>›</Text>
            </Pressable>
          ))
        )}
      </ScrollView>

      <Fab actions={[
        { icon: '👪', label: 'Create a group', onPress: () => { setError(null); setCreateGroupOpen(true); } },
        { icon: '🔑', label: 'Join with a code', onPress: () => { setError(null); setJoinGroupOpen(true); } },
      ]} />

      {createGroupOpen && (
        <Modal visible transparent animationType="fade" onRequestClose={() => setCreateGroupOpen(false)}>
          <Pressable style={styles.miniBackdrop} onPress={() => setCreateGroupOpen(false)}>
            <Pressable style={styles.miniCard} onPress={() => {}}>
              <Text style={styles.miniTitle}>Create a group</Text>
              <TextInput
                style={styles.miniInput}
                placeholder="Group name"
                value={name}
                onChangeText={setName}
                autoFocus
              />
              {error && <Text style={styles.error}>{error}</Text>}
              <Pressable
                onPress={create}
                disabled={creating || name.trim().length < 2}
                style={[styles.miniBtn, (creating || name.trim().length < 2) && { opacity: 0.5 }]}
              >
                <Text style={styles.miniBtnText}>{creating ? '…' : 'Create'}</Text>
              </Pressable>
            </Pressable>
          </Pressable>
        </Modal>
      )}
      {joinGroupOpen && (
        <Modal visible transparent animationType="fade" onRequestClose={() => setJoinGroupOpen(false)}>
          <Pressable style={styles.miniBackdrop} onPress={() => setJoinGroupOpen(false)}>
            <Pressable style={styles.miniCard} onPress={() => {}}>
              <Text style={styles.miniTitle}>Join with a code</Text>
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
                onPress={redeem}
                disabled={redeeming || !addCode.trim()}
                style={[styles.miniBtn, (redeeming || !addCode.trim()) && { opacity: 0.5 }]}
              >
                <Text style={styles.miniBtnText}>{redeeming ? '…' : 'Join'}</Text>
              </Pressable>
            </Pressable>
          </Pressable>
        </Modal>
      )}

      {geForm && (
        <GroupEventForm
          owner={meId}
          mode={geForm}
          friends={friends}
          groups={groups}
          onClose={() => setGeForm(null)}
          onDone={(ge) => { onGroupEventChanged(ge); setGeForm(null); }}
        />
      )}
      {liveViewingGe && (
        <GroupEventDetail
          event={liveViewingGe}
          meId={meId}
          onClose={() => setViewingGe(null)}
          onEditMine={() => setEditingGe(liveViewingGe)}
          onLeave={async () => { await onLeaveGroupEvent(liveViewingGe.id); setViewingGe(null); }}
          onEventChanged={onGroupEventChanged}
        />
      )}
      {editingGe && (
        <EditParticipationModal
          owner={meId}
          event={editingGe}
          mine={editingGe.participants.find((p) => p.owner === meId)!}
          onClose={() => setEditingGe(null)}
          onSaved={(ge) => { onGroupEventChanged(ge); setEditingGe(null); }}
        />
      )}

      {liveViewing && (
        <GroupDetail
          group={liveViewing}
          meId={meId}
          onOpenChat={onOpenChat}
          onClose={() => setViewing(null)}
          onLeaveOrRemove={async (memberOwner) => {
            await onLeaveOrRemove(liveViewing.id, memberOwner);
            if (memberOwner === meId) setViewing(null);
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f7f8fc', paddingHorizontal: 16, paddingTop: 16 },
  title: { fontSize: 22, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', marginBottom: 12 },
  handleRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingHorizontal: 16, paddingTop: 56, paddingBottom: 8,
  },
  close: { fontSize: 15, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  mintedBox: { marginHorizontal: 16, backgroundColor: '#eef2ff', borderRadius: 10, padding: 12 },
  mintedLabel: { fontSize: 12, color: '#4338ca', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  mintedCode: { fontSize: 20, letterSpacing: 3, color: '#312e81', fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  groupCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: '#fff', borderRadius: 16, padding: 14, marginBottom: 10,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  groupCardName: { fontSize: 17, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#0f172a' },
  groupCardMeta: { fontSize: 13, color: '#64748b', marginTop: 2 },
  avatarCircle: {
    width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center',
  },
  avatarInitial: { color: '#fff', fontSize: 18, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
  chev: { fontSize: 22, color: '#cbd5e1', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  miniBackdrop: {
    flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', alignItems: 'center', justifyContent: 'center',
  },
  miniCard: { width: '84%', backgroundColor: '#fff', borderRadius: 18, padding: 18 },
  miniTitle: { fontSize: 17, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', marginBottom: 10 },
  miniInput: {
    borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15,
  },
  miniBtn: {
    backgroundColor: '#3B6FF0', borderRadius: 12, paddingVertical: 12,
    alignItems: 'center', marginTop: 12,
  },
  miniBtnText: { color: '#fff', fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  groupChatBtn: {
    marginTop: 12, backgroundColor: '#3B6FF0', borderRadius: 12,
    paddingVertical: 11, alignItems: 'center',
  },
  groupChatBtnText: { color: '#fff', fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  linkText: { fontSize: 14, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  inviteBtn: { backgroundColor: '#3B6FF0', borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  inviteBtnText: { color: '#fff', fontSize: 14, fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  inviteBtnOutline: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#3B6FF0' },
  inviteBtnOutlineText: { color: '#3B6FF0' },
  divider: { height: 1, backgroundColor: '#e2e8f0', marginVertical: 20 },
  sectionLabel: {
    fontSize: 12, color: '#94a3b8', fontFamily: 'Nunito_700Bold', fontWeight: '700',
    textTransform: 'uppercase', letterSpacing: 0.5, marginTop: 20, marginBottom: 8,
  },
  addRow: { flexDirection: 'row', gap: 8 },
  addInput: {
    flex: 1, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15,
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
  memberCount: { fontSize: 13, color: '#94a3b8' },
  remove: { fontSize: 13, color: '#dc2626', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
});
