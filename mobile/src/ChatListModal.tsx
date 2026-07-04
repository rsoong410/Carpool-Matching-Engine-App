/**
 * Chat inbox (modal): every conversation you're part of, newest activity first,
 * with per-thread unread badges. Tapping one opens that thread (ChatModal).
 */

import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ChatSummary, ChatThread } from './types';

function ago(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  let h = d.getHours();
  const ap = h < 12 ? 'AM' : 'PM';
  h = ((h + 11) % 12) + 1;
  return `${h}:${String(d.getMinutes()).padStart(2, '0')} ${ap}`;
}

export function ChatListModal({
  visible,
  chats,
  onOpen,
  onClose,
}: {
  visible: boolean;
  chats: ChatSummary[];
  onOpen: (thread: ChatThread, title: string) => void;
  onClose: () => void;
}) {
  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.screen}>
        <View style={styles.handleRow}>
          <Text style={styles.title}>💬 Chats</Text>
          <Pressable onPress={onClose} hitSlop={10}>
            <Text style={styles.close}>Close</Text>
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
          {chats.length === 0 ? (
            <Text style={styles.empty}>
              No conversations yet. Message a driver or rider to start one.
            </Text>
          ) : (
            chats.map((c) => {
              const isGroup = c.kind === 'group';
              const title = isGroup
                ? c.group_name ?? 'Group chat'
                : c.counterpart_username ?? 'Someone';
              const thread: ChatThread = isGroup
                ? { kind: 'group', groupId: c.group_id! }
                : { kind: 'direct', counterpartOwner: c.counterpart_owner! };
              return (
                <Pressable
                  key={isGroup ? `g-${c.group_id}` : `d-${c.counterpart_owner}`}
                  onPress={() => onOpen(thread, title)}
                  style={styles.row}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={styles.name} numberOfLines={1}>
                      {isGroup ? '👪 ' : ''}{title}
                    </Text>
                    <Text style={[styles.preview, c.unread > 0 && styles.previewUnread]} numberOfLines={1}>
                      {c.last_body ?? ''}
                    </Text>
                  </View>
                  <View style={styles.meta}>
                    <Text style={styles.time}>{ago(c.last_at)}</Text>
                    {c.unread > 0 && (
                      <View style={styles.badge}>
                        <Text style={styles.badgeText}>{c.unread}</Text>
                      </View>
                    )}
                  </View>
                </Pressable>
              );
            })
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 16, paddingTop: 56, paddingBottom: 8 },
  handleRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8,
  },
  title: { fontSize: 18, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111' },
  close: { fontSize: 15, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  empty: { textAlign: 'center', color: '#94a3b8', marginTop: 32, fontSize: 14 },
  row: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9', gap: 12,
  },
  name: { fontSize: 15, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a' },
  preview: { fontSize: 13, color: '#64748b', marginTop: 2 },
  previewUnread: { color: '#0f172a', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  meta: { alignItems: 'flex-end', gap: 4 },
  time: { fontSize: 11, color: '#94a3b8' },
  badge: {
    minWidth: 20, height: 20, borderRadius: 10, backgroundColor: '#ef4444',
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6,
  },
  badgeText: { color: '#fff', fontSize: 12, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800' },
});
