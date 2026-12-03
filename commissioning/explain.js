// Copyright (C) 2026 Piers Finlayson <piers@piers.rocks>
//
// MIT License

// airfrog.org/commissioning's message for an error and the step to take next,
// as [message, next].

import { detail } from '../js/setup/format.js';
import { COMMISSIONING_FIRMWARE } from '../js/messages.js';

export function sentence(e) {
  const s = e?.message || String(e);
  return /[.!?]$/.test(s) ? s : s + '.';
}

// An error starting Airfrog's firmware and reading its settings. setup is
// Airfrog's internal JS setup module, whose serial client's errors these are.
// button is the label of the button selected.
export function explainStart(err, setup, button) {
  if (setup && err instanceof setup.HelloTimeoutError) {
    return [COMMISSIONING_FIRMWARE.NO_SERIAL_RESPONSE, COMMISSIONING_FIRMWARE.CHECK_SERIAL_WIRING(button)];
  }
  if (setup && err instanceof setup.ClosedError) {
    return [sentence(err), COMMISSIONING_FIRMWARE.CHECK_ADAPTER];
  }
  if (err instanceof DOMException) {
    return [COMMISSIONING_FIRMWARE.SERIAL_FAILED(detail(err)), COMMISSIONING_FIRMWARE.CHECK_ADAPTER];
  }
  return [sentence(err), COMMISSIONING_FIRMWARE.SELECT_AGAIN(button)];
}
