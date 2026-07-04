/**
 * One conversation (modal) — a persistent DIRECT thread with one other
 * person, or a GROUP's shared room. There's no push in Expo Go, so we poll
 * every few seconds while the chat is open.
 */

import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { getChatMessages, sendChatMessage } from './api';
import { ChatThread, Message } from './types';

function hhmm(iso: string): string {
  const d = new Date(iso);
  let h = d.getHours();
  const ap = h < 12 ? 'AM' : 'PM';
  h = ((h + 11) % 12) + 1;
  return `${h}:${String(d.getMinutes()).padStart(2, '0')} ${ap}`;
}

export function ChatModal({
  owner,
  thread,
  title,
  onClose,
}: {
  owner: string;
  thread: ChatThread | null;
  title: string;
  onClose: () => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<FlatList<Message>>(null);

  // In a group room many people write, so every non-mine bubble is named;
  // in a 1:1 thread the header already says who "they" are.
  const isGroup = thread?.kind === 'group';

  // Load + poll the thread while open.
  useEffect(() => {
    if (!thread) return;
    let alive = true;
    setLoading(true);
    const load = () =>
      getChatMessages(owner, thread)
        .then((m) => { if (alive) { setMessages(m); setError(null); } })
        .catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); })
        .finally(() => { if (alive) setLoading(false); });
    load();
    const id = setInterval(load, 4000);
    return () => { alive = false; clearInterval(id); };
    // Thread identity, not object identity — the caller may rebuild the object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, thread?.kind, thread?.kind === 'direct' ? thread.counterpartOwner : thread?.groupId]);

  async function send() {
    const body = input.trim();
    if (!body || !thread) return;
    setSending(true);
    setInput('');
    try {
      const m = await sendChatMessage(owner, thread, body);
      setMessages((cur) => [...cur, m]);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setInput(body); // restore so the text isn't lost
    } finally {
      setSending(false);
    }
  }

  return (
    <Modal visible={!!thread} animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.screen}
      >
        <View style={styles.handleRow}>
          <Text style={styles.title} numberOfLines={1}>
            {isGroup ? '👪' : '💬'} {title}
          </Text>
          <Pressable onPress={onClose} hitSlop={10}>
            <Text style={styles.close}>Close</Text>
          </Pressable>
        </View>

        {loading ? (
          <ActivityIndicator style={{ marginVertical: 24 }} />
        ) : (
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(m) => m.id}
            contentContainerStyle={{ paddingVertical: 8, gap: 6, flexGrow: 1 }}
            onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
            ListEmptyComponent={
              <Text style={styles.empty}>No messages yet — say hello 👋</Text>
            }
            renderItem={({ item }) => (
              <View style={[styles.bubble, item.mine ? styles.mine : styles.theirs]}>
                {!item.mine && (
                  <Text style={styles.sender}>{item.sender_username ?? 'Them'}</Text>
                )}
                <Text style={[styles.body, item.mine && { color: '#fff' }]}>{item.body}</Text>
                <Text style={[styles.time, item.mine && { color: '#dbeafe' }]}>
                  {hhmm(item.created_at)}
                </Text>
              </View>
            )}
          />
        )}

        {error && <Text style={styles.error}>{error}</Text>}

        <View style={styles.inputRow}>
          <TextInput
            style={styles.input}
            value={input}
            onChangeText={setInput}
            placeholder="Message…"
            multiline
          />
          <Pressable
            onPress={send}
            disabled={sending || !input.trim()}
            style={[styles.sendBtn, (sending || !input.trim()) && { opacity: 0.5 }]}
          >
            <Text style={styles.sendText}>{sending ? '…' : 'Send'}</Text>
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1, backgroundColor: '#fff',
    paddingHorizontal: 16, paddingTop: 56, paddingBottom: 10,
  },
  handleRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    marginBottom: 4, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  title: { fontSize: 17, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', color: '#111', flex: 1, marginRight: 12 },
  close: { fontSize: 15, color: '#3B6FF0', fontFamily: 'Nunito_600SemiBold', fontWeight: '600' },
  empty: { textAlign: 'center', color: '#94a3b8', marginTop: 32, fontSize: 14 },
  bubble: { maxWidth: '80%', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8 },
  mine: { alignSelf: 'flex-end', backgroundColor: '#3B6FF0', borderBottomRightRadius: 4 },
  theirs: { alignSelf: 'flex-start', backgroundColor: '#f1f5f9', borderBottomLeftRadius: 4 },
  sender: { fontSize: 11, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#64748b', marginBottom: 2 },
  body: { fontSize: 15, color: '#0f172a' },
  time: { fontSize: 10, color: '#94a3b8', marginTop: 3, alignSelf: 'flex-end' },
  error: { color: '#b91c1c', fontSize: 13, marginVertical: 6 },
  inputRow: {
    flexDirection: 'row', alignItems: 'flex-end', gap: 8, paddingTop: 8,
    borderTopWidth: 1, borderTopColor: '#f1f5f9',
  },
  input: {
    flex: 1, borderWidth: 1, borderColor: '#d1d5db', borderRadius: 18,
    paddingHorizontal: 14, paddingVertical: 9, fontSize: 15, color: '#111', maxHeight: 110,
  },
  sendBtn: {
    backgroundColor: '#3B6FF0', borderRadius: 18, paddingHorizontal: 18, paddingVertical: 11,
  },
  sendText: { color: '#fff', fontFamily: 'Nunito_700Bold', fontWeight: '700', fontSize: 15 },
});
