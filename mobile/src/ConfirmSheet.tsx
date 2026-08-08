/**
 * A clean, in-app confirmation sheet — replaces the OS `Alert.alert` for
 * decisions (leave an event, back out of a ride, delete, hand off the wheel).
 * The native alert right-aligns a stacked list of buttons, which reads
 * awkwardly; this is a rounded bottom sheet with a clear title, secondary
 * message, and buttons laid out left → right.
 *
 * Two buttons render side by side (secondary left, primary right — the
 * conventional confirm-on-the-right placement). Three or more stack as
 * full-width rows (long labels don't fit three-across on a phone), primary
 * on top.
 */

import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import { UI } from './theme';

export type ConfirmAction = {
  label: string;
  onPress?: () => void;
  // 'primary' = blue fill, 'destructive' = red fill, 'cancel' = quiet gray.
  kind?: 'primary' | 'destructive' | 'cancel';
};

export type ConfirmConfig = {
  title: string;
  message?: string;
  actions: ConfirmAction[];
};

export function ConfirmSheet({
  config,
  onClose,
}: {
  config: ConfirmConfig | null;
  onClose: () => void;
}) {
  if (!config) return null;
  const { title, message, actions } = config;
  const twoAcross = actions.length === 2;

  function press(a: ConfirmAction) {
    onClose();
    a.onPress?.();
  }

  const Btn = ({ a, style }: { a: ConfirmAction; style?: object }) => {
    const kind = a.kind ?? 'primary';
    return (
      <Pressable
        onPress={() => press(a)}
        style={[
          styles.btn,
          kind === 'primary' && styles.btnPrimary,
          kind === 'destructive' && styles.btnDestructive,
          kind === 'cancel' && styles.btnCancel,
          style,
        ]}
      >
        <Text
          style={[
            styles.btnText,
            kind === 'primary' && styles.btnTextPrimary,
            kind === 'destructive' && styles.btnTextDestructive,
            kind === 'cancel' && styles.btnTextCancel,
          ]}
        >
          {a.label}
        </Text>
      </Pressable>
    );
  };

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.card} onPress={() => {}}>
          <Text style={styles.title}>{title}</Text>
          {message ? <Text style={styles.message}>{message}</Text> : null}
          {twoAcross ? (
            <View style={styles.row}>
              {/* secondary on the left, primary on the right */}
              <Btn a={actions[0]} style={{ flex: 1 }} />
              <Btn a={actions[1]} style={{ flex: 1 }} />
            </View>
          ) : (
            <View style={styles.stack}>
              {actions.map((a, i) => (
                <Btn key={i} a={a} style={{ alignSelf: 'stretch' }} />
              ))}
            </View>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1, backgroundColor: 'rgba(15,23,42,0.45)',
    justifyContent: 'center', paddingHorizontal: 24,
  },
  card: {
    backgroundColor: UI.card, borderRadius: 20, padding: 22,
    // A soft lift off the backdrop.
    shadowColor: '#000', shadowOpacity: 0.18, shadowRadius: 24,
    shadowOffset: { width: 0, height: 8 }, elevation: 8,
  },
  title: {
    fontSize: 19, fontWeight: '800',
    color: UI.textPrimary,
  },
  message: {
    fontSize: 14.5, color: UI.textSecondary, marginTop: 8, lineHeight: 21,
    fontWeight: '600',
  },
  row: { flexDirection: 'row', gap: 10, marginTop: 20 },
  stack: { gap: 10, marginTop: 20 },
  btn: {
    borderRadius: 12, paddingVertical: 13, paddingHorizontal: 16,
    alignItems: 'center', justifyContent: 'center',
  },
  // Soft, pastel fills with a saturated label (same shade family as the
  // approval-green buttons the user liked), not loud solid blocks.
  btnPrimary: { backgroundColor: '#dbeafe' },        // soft blue
  btnDestructive: { backgroundColor: '#fee2e2' },     // soft red
  btnCancel: { backgroundColor: '#f1f5f9' },          // gray — the quiet "Never mind"
  btnText: { fontSize: 15, fontWeight: '800' },
  btnTextPrimary: { color: '#2F6FD6' },
  btnTextDestructive: { color: '#b91c1c' },
  btnTextCancel: { color: '#64748b' },
});
