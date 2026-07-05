/**
 * Floating action button (bottom-right ⊕) that opens a small centered menu
 * of actions — replaces stacks of inline forms at the bottom of list tabs
 * (Groups/Friends): the list breathes, and create/join flows live behind
 * one obvious button, Life360-style.
 */

import { useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';

export interface FabAction {
  icon: string;
  label: string;
  onPress: () => void;
}

export function Fab({ actions }: { actions: FabAction[] }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable onPress={() => setOpen(true)} style={styles.fab} hitSlop={6}>
        <Text style={styles.fabPlus}>＋</Text>
      </Pressable>
      {open && (
        <Modal visible transparent animationType="fade" onRequestClose={() => setOpen(false)}>
          <Pressable style={styles.backdrop} onPress={() => setOpen(false)}>
            <Pressable style={styles.card} onPress={() => {}}>
              {actions.map((a) => (
                <Pressable
                  key={a.label}
                  style={styles.actionRow}
                  onPress={() => { setOpen(false); a.onPress(); }}
                >
                  <Text style={styles.actionIcon}>{a.icon}</Text>
                  <Text style={styles.actionLabel}>{a.label}</Text>
                </Pressable>
              ))}
            </Pressable>
          </Pressable>
        </Modal>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  fab: {
    position: 'absolute', right: 18, bottom: 18,
    width: 56, height: 56, borderRadius: 28,
    backgroundColor: '#3B6FF0', alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOpacity: 0.25, shadowRadius: 8, shadowOffset: { width: 0, height: 3 },
    elevation: 6,
  },
  fabPlus: { color: '#fff', fontSize: 26, fontFamily: 'Nunito_800ExtraBold', fontWeight: '800', marginTop: -2 },
  backdrop: {
    flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', alignItems: 'center', justifyContent: 'center',
  },
  card: {
    width: '80%', backgroundColor: '#fff', borderRadius: 18, paddingVertical: 6,
  },
  actionRow: {
    flexDirection: 'row', alignItems: 'center', gap: 14,
    paddingHorizontal: 18, paddingVertical: 16,
  },
  actionIcon: { fontSize: 22 },
  actionLabel: { fontSize: 16, fontFamily: 'Nunito_700Bold', fontWeight: '700', color: '#0f172a' },
});
