/**
 * Groups tab — a persistent group of people (e.g. one carpool circle of
 * families), invited via a REUSABLE code/link (unlike a friend/event
 * invite, joining a group never consumes its code). Post an event to a
 * group and every member can see/join it (built in a later phase); this
 * screen is just the group itself: create, join, view members, leave.
 */

import * as Clipboard from 'expo-clipboard';
import { useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';

import { ConfirmConfig, ConfirmSheet } from './ConfirmSheet';
import { Fab } from './Fab';
import { eventEmoji, eventPlaceName } from './GroupEventDetail';
import { GroupEventForm } from './GroupEventForm';
import { GroupEventPreview } from './GroupEventPreview';
import { SUBHEAD, avatarColor } from './theme';
import { ChatThread, Friend, Group, GroupEvent, Location } from './types';

/** A group EVENT's logo is its chosen emoji, in a soft rounded tile — so the
 * same icon identifies it here, on the map pill, and in its detail header.
 * (A GROUP of people still gets the colored-initial circle, inline below.) */
function EventAvatar({ event }: { event: GroupEvent }) {
  return (
    <View style={styles.eventLogo}>
      <Text style={styles.eventLogoEmoji}>{eventEmoji(event)}</Text>
    </View>
  );
}

function GroupDetail({
  group,
  meId,
  groupEvents,
  onClose,
  onLeaveOrRemove,
  onDeleteGroup,
  onOpenChat,
  onOpenEvent,
}: {
  group: Group;
  meId: string;
  groupEvents: GroupEvent[];
  onClose: () => void;
  onLeaveOrRemove: (memberOwner: string) => Promise<void>;
  onDeleteGroup: () => Promise<void>;
  onOpenChat: (thread: ChatThread, title: string) => void;
  onOpenEvent: (ge: GroupEvent) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmConfig | null>(null);
  const [codeExpanded, setCodeExpanded] = useState(false);
  const iAmOwner = group.owner === meId;
  const myEvents = groupEvents.filter((ge) => ge.group_id === group.id);
  async function share() {
    try {
      await Share.share({
        message: `Join "${group.name}" on Carpool! Open the app, go to Groups, and enter: ${group.invite_code}`,
      });
    } catch { /* dismissed */ }
  }
  function confirmLeave(memberOwner: string, isMe: boolean, name: string) {
    setConfirm({
      title: isMe ? 'Leave this group?' : `Remove ${name}?`,
      message: isMe ? "You can rejoin later with the group's code." : 'They can rejoin later with the group\'s code.',
      actions: [
        { label: 'Cancel', kind: 'cancel' },
        { label: isMe ? 'Leave' : 'Remove', kind: 'destructive', onPress: () => onLeaveOrRemove(memberOwner) },
      ],
    });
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
        <ScrollView contentContainerStyle={{ paddingBottom: 32 }}>
          <Text style={styles.sectionLabel}>
            {myEvents.length > 0 ? `${myEvents.length} event${myEvents.length === 1 ? '' : 's'}` : 'Events'}
          </Text>
          {myEvents.length === 0 ? (
            <Text style={styles.empty}>No events posted to this group yet.</Text>
          ) : (
            myEvents.map((ge) => (
              <Pressable key={ge.id} onPress={() => onOpenEvent(ge)} style={styles.eventRow}>
                <EventAvatar event={ge} />
                <View style={{ flex: 1 }}>
                  <Text style={styles.name} numberOfLines={1}>{eventPlaceName(ge)}</Text>
                  <Text style={styles.memberCount}>
                    {ge.participants.filter((p) => p.status === 'joined').length} joined
                  </Text>
                </View>
                <Text style={styles.chev}>›</Text>
              </Pressable>
            ))
          )}

          <Text style={styles.sectionLabel}>{group.members.length} member{group.members.length === 1 ? '' : 's'}</Text>
          {group.members.map((m) => {
            const isMe = m.owner === meId;
            return (
              <View key={m.owner} style={styles.row}>
                <Text style={styles.name} numberOfLines={1}>
                  {isMe ? 'You' : m.username ?? 'Someone'}{m.role === 'owner' ? ' · owner' : ''}
                </Text>
                {(isMe || iAmOwner) && !(iAmOwner && isMe && group.members.length > 1) && (
                  <Pressable onPress={() => confirmLeave(m.owner, isMe, m.username ?? 'this member')} hitSlop={8}>
                    <Text style={styles.remove}>{isMe ? 'Leave' : 'Remove'}</Text>
                  </Pressable>
                )}
              </View>
            );
          })}

          <Pressable
            onPress={() => { onClose(); onOpenChat({ kind: 'group', groupId: group.id }, group.name); }}
            style={[styles.groupChatBtn, { marginTop: 20 }]}
          >
            <Text style={styles.groupChatBtnText}>💬 Group chat</Text>
          </Pressable>

          <Pressable onPress={() => setCodeExpanded((v) => !v)} style={styles.codeToggle}>
            <Text style={styles.codeToggleText}>Invite code {codeExpanded ? '▴' : '▾'}</Text>
          </Pressable>
          {codeExpanded && (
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
          )}

          {/* Delete the whole group — owner only. Events posted to it survive. */}
          {iAmOwner && (
            <Pressable
              onPress={() => setConfirm({
                title: 'Delete this group?',
                message: 'The group and its chat disappear for everyone. Events you posted to it stay (they become code-only).',
                actions: [
                  { label: 'Cancel', kind: 'cancel' },
                  { label: 'Delete group', kind: 'destructive', onPress: () => void onDeleteGroup() },
                ],
              })}
              style={styles.deleteGroupBtn}
            >
              <Text style={styles.deleteGroupText}>Delete this group</Text>
            </Pressable>
          )}
        </ScrollView>
      </View>
      <ConfirmSheet config={confirm} onClose={() => setConfirm(null)} />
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
  onDeleteGroup,
  friends = [],
  groupEvents,
  groupEventsLoading,
  onGroupEventChanged,
  onLeaveGroupEvent,
  onOpenChat,
  onOpenJoinedEvent,
  prefillHome = null,
}: {
  groups: Group[];
  loading: boolean;
  meId: string;
  onCreate: (name: string) => Promise<void>;
  onRedeem: (code: string) => Promise<void>;
  onLeaveOrRemove: (groupId: string, memberOwner: string) => Promise<void>;
  onDeleteGroup: (groupId: string) => Promise<void>;
  groupEvents: GroupEvent[];
  groupEventsLoading: boolean;
  // Created, joined, or edited — the parent refreshes its own list from the
  // returned event (it's already the full up-to-date object).
  // For the create flow's Share step (invite friends directly).
  friends?: Friend[];
  onGroupEventChanged: (ge: GroupEvent) => void;
  onLeaveGroupEvent: (groupEventId: string) => Promise<void>;
  onOpenChat: (thread: ChatThread, title: string) => void;
  // Open a JOINED event's detail. Routed UP to App so it renders the ONE
  // shared GroupEventDetail with the same props (initial date, creator
  // delete, …) the main screen uses — otherwise the two entry points showed
  // subtly different detail screens.
  onOpenJoinedEvent: (ge: GroupEvent) => void;
  // The account's saved home — prefilled on the join form opened from a
  // preview, so most people never have to type it.
  prefillHome?: Location | null;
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
  // Tapping an event you HAVEN'T joined opens this preview (description +
  // everyone's homes on a map + people list) instead of the participant-only
  // detail screen, which had no join affordance at all for a non-participant.
  const [previewingGe, setPreviewingGe] = useState<GroupEvent | null>(null);
  const livePreviewingGe = previewingGe ? groupEvents.find((g) => g.id === previewingGe.id) ?? null : null;
  const [joiningGe, setJoiningGe] = useState<GroupEvent | null>(null);
  // A JOINED event opens the shared detail (routed up to App); an unjoined one
  // opens the local preview. Keeping the joined detail in ONE place (App) is
  // what makes the main-screen and Groups-page detail identical.
  function openEvent(ge: GroupEvent) {
    if (ge.joined) onOpenJoinedEvent(ge);
    else setPreviewingGe(ge);
  }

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
            <Pressable key={ge.id} onPress={() => openEvent(ge)} style={styles.eventRow}>
              <EventAvatar event={ge} />
              <View style={{ flex: 1 }}>
                <Text style={styles.name} numberOfLines={1}>{eventPlaceName(ge)}</Text>
                <Text style={styles.memberCount}>{ge.participants.length} joined</Text>
              </View>
              <Text style={styles.chev}>›</Text>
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
      {livePreviewingGe && (
        <GroupEventPreview
          event={livePreviewingGe}
          onClose={() => setPreviewingGe(null)}
          onJoin={() => { setJoiningGe(livePreviewingGe); setPreviewingGe(null); }}
        />
      )}
      {joiningGe && (
        <GroupEventForm
          owner={meId}
          mode="broadcast"
          inviteEvent={joiningGe}
          prefillHome={prefillHome}
          onClose={() => setJoiningGe(null)}
          onDone={(ge) => { onGroupEventChanged(ge); setJoiningGe(null); onOpenJoinedEvent(ge); }}
        />
      )}

      {liveViewing && (
        <GroupDetail
          group={liveViewing}
          meId={meId}
          groupEvents={groupEvents}
          onOpenChat={onOpenChat}
          onOpenEvent={(ge) => { setViewing(null); openEvent(ge); }}
          onClose={() => setViewing(null)}
          onLeaveOrRemove={async (memberOwner) => {
            await onLeaveOrRemove(liveViewing.id, memberOwner);
            if (memberOwner === meId) setViewing(null);
          }}
          onDeleteGroup={async () => { await onDeleteGroup(liveViewing.id); setViewing(null); }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  // Standardized top inset — every tab's title starts at the same height
  // (matches the weekly planner; 16 sat the title under the status bar).
  screen: { flex: 1, backgroundColor: '#f7f8fc', paddingHorizontal: 16, paddingTop: 44 },
  title: { fontSize: 22, fontWeight: '800', color: '#111', marginBottom: 12 },
  handleRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingHorizontal: 16, paddingTop: 56, paddingBottom: 8,
  },
  close: { fontSize: 15, color: '#4A90E2', fontWeight: '600' },
  mintedBox: { marginHorizontal: 16, backgroundColor: '#eff6ff', borderRadius: 10, padding: 12 },
  mintedLabel: { fontSize: 12, color: '#2F6FD6', fontWeight: '600' },
  mintedCode: { fontSize: 20, letterSpacing: 3, color: '#1e3a8a', fontWeight: '800' },
  groupCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: '#fff', borderRadius: 16, padding: 14, marginBottom: 10,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  groupCardName: { fontSize: 17, fontWeight: '800', color: '#0f172a' },
  groupCardMeta: { fontSize: 13, color: '#64748b', marginTop: 2 },
  avatarCircle: {
    width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center',
  },
  avatarInitial: { color: '#fff', fontSize: 18, fontWeight: '800' },
  // The event's emoji logo — a soft blue rounded tile, matching the map pill.
  eventLogo: {
    width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center',
    backgroundColor: '#eff6ff',
  },
  eventLogoEmoji: { fontSize: 22 },
  chev: { fontSize: 22, color: '#cbd5e1', fontWeight: '700' },
  eventRow: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: '#fff', borderRadius: 14, padding: 12, marginBottom: 8,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  codeToggle: { alignItems: 'center', paddingVertical: 12, marginTop: 12 },
  codeToggleText: { fontSize: 13, color: '#4A90E2', fontWeight: '700' },
  deleteGroupBtn: {
    marginTop: 24, marginBottom: 8, backgroundColor: '#fef2f2', borderRadius: 12,
    paddingVertical: 14, alignItems: 'center', borderWidth: 1, borderColor: '#fecaca',
  },
  deleteGroupText: { fontSize: 15, color: '#dc2626', fontWeight: '800' },
  miniBackdrop: {
    flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', alignItems: 'center', justifyContent: 'center',
  },
  miniCard: { width: '84%', backgroundColor: '#fff', borderRadius: 18, padding: 18 },
  miniTitle: { fontSize: 17, fontWeight: '800', color: '#111', marginBottom: 10 },
  miniInput: {
    borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15,
  },
  miniBtn: {
    backgroundColor: '#e6effc', borderRadius: 14, paddingVertical: 13,
    alignItems: 'center', marginTop: 12,
  },
  miniBtnText: { color: '#2F6FD6', fontSize: 15, fontWeight: '700' },
  groupChatBtn: {
    marginTop: 12, backgroundColor: '#e6effc', borderRadius: 14,
    paddingVertical: 12, alignItems: 'center',
  },
  groupChatBtnText: { color: '#2F6FD6', fontSize: 14, fontWeight: '700' },
  linkText: { fontSize: 14, color: '#4A90E2', fontWeight: '700' },
  inviteBtn: { backgroundColor: '#e6effc', borderRadius: 14, paddingVertical: 13, alignItems: 'center' },
  inviteBtnText: { color: '#2F6FD6', fontSize: 14, fontWeight: '700' },
  inviteBtnOutline: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#c4dbf8' },
  inviteBtnOutlineText: { color: '#4A90E2' },
  divider: { height: 1, backgroundColor: '#e2e8f0', marginVertical: 20 },
  sectionLabel: {
    ...SUBHEAD,
    marginTop: 20, marginBottom: 8,
  },
  addRow: { flexDirection: 'row', gap: 8 },
  addInput: {
    flex: 1, borderWidth: 1, borderColor: '#e2e8f0', borderRadius: 10,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: 15,
  },
  addBtn: { backgroundColor: '#0f172a', borderRadius: 10, paddingHorizontal: 18, justifyContent: 'center' },
  addBtnText: { color: '#fff', fontSize: 14, fontWeight: '700' },
  error: { color: '#dc2626', fontSize: 13, marginTop: 8 },
  empty: { textAlign: 'center', color: '#94a3b8', marginTop: 24, fontSize: 14 },
  row: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  name: { fontSize: 15, fontWeight: '700', color: '#0f172a', flex: 1 },
  memberCount: { fontSize: 13, color: '#94a3b8' },
  remove: { fontSize: 13, color: '#dc2626', fontWeight: '600' },
});
