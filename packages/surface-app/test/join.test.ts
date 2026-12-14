// @vitest-environment jsdom
import { REFUSALS } from '@glass-factory/surface';
import { screen } from '@testing-library/dom';
import { userEvent } from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api.ts';
import { joinPage } from '../src/app.ts';
import { fakeApi, mount } from './harness.ts';

describe('join', () => {
  it('submitting a name posts { token, name }', async () => {
    const api = fakeApi({ 'POST /api/join': () => ({ person: { id: 'p', handle: 'member-aaaaaa', name: 'Ana Lima', role: 'owner' } }) });
    const restart = vi.fn();
    history.replaceState(null, '', '/join/tok_123');
    mount((ctx) => joinPage(ctx, 'tok_123'), { api, restart });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Name shown to teammates'), '  Ana Lima ');
    await user.click(screen.getByRole('button', { name: 'Join room' }));
    expect(api.calls.find((c) => c.path === '/api/join')).toEqual({ method: 'POST', path: '/api/join', body: { token: 'tok_123', name: 'Ana Lima' } });
    // signed in: the join link leaves the address bar and history, and the app boots again
    expect(location.pathname).toBe('/room');
    expect(restart).toHaveBeenCalledOnce();
  });

  for (const [status, message] of [[400, REFUSALS.name], [400, REFUSALS.short], [400, REFUSALS.reserved], [409, REFUSALS.taken], [400, REFUSALS.invalid], [410, REFUSALS.used], [410, REFUSALS.expired]] as const) {
    it(`a refusal shows under the field as an alert: ${message}`, async () => {
      const api = fakeApi({ 'POST /api/join': new ApiError(status, message) });
      mount((ctx) => joinPage(ctx, 'tok_123'), { api });
      const user = userEvent.setup();
      await user.type(screen.getByLabelText('Name shown to teammates'), 'Sam Ortiz');
      await user.click(screen.getByRole('button', { name: 'Join room' }));
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBe(message);
      // under the field: the alert follows the input, and the input names it
      const input = screen.getByLabelText('Name shown to teammates');
      expect(input.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(input.getAttribute('aria-describedby')).toBe(alert.id);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect((screen.getByRole('button', { name: 'Join room' }) as HTMLButtonElement).disabled).toBe(false);
    });
  }

  it('the button is disabled while the request is in flight', async () => {
    let release: (v: unknown) => void = () => undefined;
    const api = fakeApi({ 'POST /api/join': () => new Promise((r) => (release = r)) });
    mount((ctx) => joinPage(ctx, 'tok_123'), { api });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Name shown to teammates'), 'Sam Ortiz');
    const button = screen.getByRole('button', { name: 'Join room' }) as HTMLButtonElement;
    await user.click(button);
    expect(button.disabled).toBe(true);
    await user.click(button);
    expect(api.calls.filter((c) => c.path === '/api/join')).toHaveLength(1);
    release(new ApiError(409, REFUSALS.taken));
    await screen.findByRole('alert');
    expect(button.disabled).toBe(false);
  });

  it('without a token there is no form, only the notice', () => {
    mount((ctx) => joinPage(ctx, null, REFUSALS.signIn));
    expect(screen.getByText(REFUSALS.signIn)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Join room' })).toBeNull();
  });
});
