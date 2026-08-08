/**
 * Login / sign-up screen.
 *
 * On success it hands the parent a token (the user id) + username, which become
 * the identity for everything else (events are owned by this id). The token is
 * persisted by the parent so you stay logged in across reloads.
 */

import { useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  TouchableWithoutFeedback,
  View,
} from 'react-native';

import { login, signup } from './api';

export function LoginScreen({
  onAuth,
}: {
  onAuth: (token: string, username: string, isSignup: boolean) => void;
}) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (mode === 'signup' && password !== confirmPassword) {
      setError('Passwords don’t match.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await (mode === 'signup' ? signup : login)(username.trim(), password);
      onAuth(res.token, res.username, mode === 'signup');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  return (
    // Tapping anywhere outside a text input dismisses the keyboard — without
    // this, the keyboard (and, on some platforms, its autofill/suggestion
    // strip) stayed pinned open until you explicitly tapped a field's own
    // return key or navigated away.
    <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
    <View style={styles.container}>
      <Text style={styles.logoMark}>🚗💨</Text>
      <Text style={styles.title}>SchlApp</Text>
      <Text style={styles.tagline}>Getting every kid where they need to be — together.</Text>
      <Text style={styles.subtitle}>
        {mode === 'login' ? 'Welcome back! Log in to your family account.' : 'Create your family account'}
      </Text>
      {mode === 'signup' && (
        <Text style={styles.signupHint}>
          Just a username and password to start — you'll add your contact info
          (phone, email, home) right after, before your first event.
        </Text>
      )}

      <TextInput
        style={styles.input}
        placeholder="Username"
        autoCapitalize="none"
        value={username}
        onChangeText={setUsername}
      />
      <TextInput
        style={styles.input}
        placeholder="Password"
        secureTextEntry
        value={password}
        onChangeText={setPassword}
      />
      {mode === 'signup' && (
        <TextInput
          style={styles.input}
          placeholder="Confirm password"
          secureTextEntry
          value={confirmPassword}
          onChangeText={setConfirmPassword}
        />
      )}

      {error && <Text style={styles.error}>{error}</Text>}

      <Pressable style={[styles.button, loading && { opacity: 0.6 }]} onPress={submit} disabled={loading}>
        {loading ? (
          <ActivityIndicator color="#fff" />
        ) : (
          <Text style={styles.buttonText}>{mode === 'login' ? 'Log in' : 'Sign up'}</Text>
        )}
      </Pressable>

      <Pressable
        onPress={() => {
          // Switching modes used to leave whatever was typed sitting in the
          // boxes — so a username/password just typed to log in would carry
          // straight over into "create account," which reads as if it's
          // about to reuse them. Always start the other mode with blank
          // fields instead.
          setMode(mode === 'login' ? 'signup' : 'login');
          setUsername('');
          setPassword('');
          setConfirmPassword('');
          setError(null);
        }}
      >
        <Text style={styles.switch}>
          {mode === 'login' ? "No account? Sign up" : 'Have an account? Log in'}
        </Text>
      </Pressable>
    </View>
    </TouchableWithoutFeedback>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f7f8fc', justifyContent: 'center', paddingHorizontal: 28 },
  logoMark: { fontSize: 40, textAlign: 'center', marginBottom: 6 },
  title: { fontSize: 34, fontWeight: '800', color: '#4A90E2', textAlign: 'center' },
  tagline: { fontSize: 14, color: '#64748b', textAlign: 'center', marginTop: 4 },
  subtitle: { fontSize: 15, color: '#8b93a7', textAlign: 'center', marginTop: 14, marginBottom: 28 },
  signupHint: { fontSize: 13, color: '#8b93a7', textAlign: 'center', marginTop: -20, marginBottom: 20 },
  input: {
    borderWidth: 1, borderColor: '#e2e5ee', backgroundColor: '#fff', borderRadius: 14, paddingHorizontal: 14,
    paddingVertical: 13, fontSize: 16, color: '#111', marginBottom: 12,
  },
  error: { color: '#b91c1c', fontSize: 14, marginBottom: 12, textAlign: 'center' },
  button: {
    backgroundColor: '#e6effc', borderRadius: 16, paddingVertical: 15, alignItems: 'center',
    marginTop: 4,
    shadowColor: '#4A90E2', shadowOpacity: 0.3, shadowRadius: 8, shadowOffset: { width: 0, height: 3 },
    elevation: 2,
  },
  buttonText: { color: '#2F6FD6', fontSize: 16, fontWeight: '700' },
  switch: { color: '#4A90E2', fontSize: 14, fontWeight: '600', textAlign: 'center', marginTop: 18 },
});
