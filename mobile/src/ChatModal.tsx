/**
 * Chat thread with one OTHER ACCOUNT (modal) — a persistent conversation,
 * not a per-ride-request one: asking the same person again later continues
 * this same thread instead of starting a new, empty-looking one (each
 * message still knows which specific request it was about, for the
 * tap-to-view links below).
 * There's no push in Expo Go, so we poll every few seconds while the chat is open.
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
import { Message } from './types';

// A system message body the backend posts right after a ride is accepted —
// recognized here and rendered as a tappable "View request" card (like an
// iMessage location-share preview) instead of plain text. Must match
// `EVENT_CARD_TEXT` in the backend's main.py exactly.
const EVENT_CARD_TEXT = '📋 Tap to view your event details';

function hhmm(iso: string): string {
  const d = new Date(iso);
  let h = d.getHours();
  const ap = h < 12 ? 'AM' : 'PM';
  h = ((h + 11) % 12) + 1;
  return `${h}:${String(d.getMinutes()).padStart(2, '0')} ${ap}`;
}

export function ChatModal({
  owner,
  counterpartOwner,
  title,
  onViewRequest,
  onClose,
}: {
  owner: string;
  counterpartOwner: string | null;
  title: string;
  // Jump from a specific message (or the latest one, via the header link)
  // straight to THAT message's request detail — not a generic "event,"
  // since one conversation can span several separate ride requests over time.
  onViewRequest?: (requestId: string) => void;
  onClose: () => void;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<FlatList<Message>>(null);

  // Load + poll the thread while open.
  useEffect(() => {
    if (!counterpartOwner) return;
    let alive = true;
    setLoading(true);
    const load = () =>
      getChatMessages(owner, counterpartOwner)
        .then((m) => { if (alive) { setMessages(m); setError(null); } })
        .catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); })
        .finally(() => { if (alive) setLoading(false); });
    load();
    const id = setInterval(load, 4000);
    return () => { alive = false; clearInterval(id); };
  }, [owner, counterpartOwner]);

  async function send() {
    const body = input.trim();
    if (!body || !counterpartOwner) return;
    setSending(true);
    setInput('');
    try {
      const m = await sendChatMessage(owner, counterpartOwner, body);
      setMessages((cur) => [...cur, m]);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setInput(body); // restore so the text isn't lost
    } finally {
      setSending(false);
    }
  }

  const latestRequestId = messages.length > 0 ? messages[messages.length - 1].request_id : null;

  return (
    <Modal visible={!!counterpartOwner} animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.screen}
      >
        <View style={styles.handleRow}>
          <Text style={styles.title} numberOfLines={1}>💬 {title}</Text>
          <Pressable onPress={onClose} hitSlop={10}>
            <Text style={styles.close}>Close</Text>
          </Pressable>
        </View>
        {latestRequestId && onViewRequest && (
          <Pressable onPress={() => onViewRequest(latestRequestId)} hitSlop={6} style={styles.viewEventRow}>
            <Text style={styles.viewEventText}>📋 View latest request ›</Text>
          </Pressable>
        )}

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
            renderItem={({ item }) => {
              const isEventCard = item.body === EVENT_CARD_TEXT;
              // The auto-posted "requested a ride to X" / "invited you to
              // ride to X" announcement (see the backend's
              // _create_request_checked) is also a link to the SPECIFIC
              // request it's about — like the dedicated event card below,
              // just reusing its own descriptive text instead of a generic
              // label.
              const isRequestAnnouncement = !isEventCard && item.body.startsWith('📨 ');
              const clickable = (isEventCard || isRequestAnnouncement) && !!onViewRequest;
              const bubble = (
                <View
                  style={[styles.bubble, isEventCard && styles.eventCard, item.mine ? styles.mine : styles.theirs]}
                >
                  {!item.mine && !isEventCard && (
                    <Text style={styles.sender}>{item.sender_username ?? 'Them'}</Text>
                  )}
                  <Text style={[isEventCard ? styles.eventCardText : styles.body, item.mine && { color: '#fff' }]}>
                    {isEventCard ? '📋 Ride details — tap to view ›' : item.body}
                    {isRequestAnnouncement ? ' ›' : ''}
                  </Text>
                  <Text style={[styles.time, item.mine && { color: '#dbeafe' }]}>
                    {hhmm(item.created_at)}
                  </Text>
                </View>
              );
              return clickable ? (
                <Pressable onPress={() => onViewRequest!(item.request_id)}>{bubble}</Pressable>
              ) : bubble;
            }}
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
  viewEventRow: { paddingVertical: 6, marginBottom: 4 },
  viewEventText: { fontSize: 13, color: '#3B6FF0', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
  empty: { textAlign: 'center', color: '#94a3b8', marginTop: 32, fontSize: 14 },
  bubble: { maxWidth: '80%', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8 },
  mine: { alignSelf: 'flex-end', backgroundColor: '#3B6FF0', borderBottomRightRadius: 4 },
  theirs: { alignSelf: 'flex-start', backgroundColor: '#f1f5f9', borderBottomLeftRadius: 4 },
  sender: { fontSize: 11, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#64748b', marginBottom: 2 },
  eventCard: { borderWidth: 1, borderColor: 'rgba(0,0,0,0.08)' },
  eventCardText: { fontSize: 14, color: '#0f172a', fontFamily: 'Nunito_700Bold', fontWeight: '700' },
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
