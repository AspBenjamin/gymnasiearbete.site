(() => {
  const form = document.querySelector('#login-form');
  const password = document.querySelector('#login-password');
  const button = form.querySelector('button');
  const error = document.querySelector('#login-error');
  const encoder = new TextEncoder();

  function showError(message) {
    error.textContent = message;
    error.hidden = false;
  }

  if (!globalThis.crypto?.subtle) {
    showError('Öppna inloggningen via HTTPS i en webbläsare som stöder kryptering.');
    return;
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (button.disabled) return;
    const plaintext = encoder.encode(password.value);
    if (plaintext.length > 1024) {
      showError('Lösenordet är för långt.');
      return;
    }
    button.disabled = true;
    error.hidden = true;

    try {
      const rsa = { name: 'RSA-OAEP', hash: 'SHA-256' };
      const publicKeyBytes = Uint8Array.from(atob(form.dataset.publicKey), char => char.charCodeAt(0));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const [publicKey, aesKey] = await Promise.all([
        crypto.subtle.importKey('spki', publicKeyBytes, rsa, false, ['wrapKey']),
        crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt'])
      ]);
      const [wrappedKey, ciphertext] = await Promise.all([
        crypto.subtle.wrapKey('raw', aesKey, publicKey, rsa),
        crypto.subtle.encrypt({
          name: 'AES-GCM', iv, additionalData: encoder.encode(form.elements.challenge.value)
        }, aesKey, plaintext)
      ]);

      const payload = String.fromCharCode(...iv, ...new Uint8Array(wrappedKey), ...new Uint8Array(ciphertext));
      form.elements.credential.value = btoa(payload).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
      password.value = '';
      form.submit();
    } catch {
      showError('Lösenordet kunde inte krypteras. Försök igen.');
      button.disabled = false;
    }
  });
  button.disabled = false;
})();
