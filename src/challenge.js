const form = document.querySelector('form');
const workStatus = document.getElementById('work-status');

async function solve() {
  const token = form.elements.token.value;
  const limit = 2 ** (16 - Number(workStatus.dataset.bits));
  const encode = new TextEncoder();
  workStatus.textContent = 'Kör webbläsarkontroll …';
  for (let candidate = 0; candidate <= 0xffffffff; candidate++) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', encode.encode(`${token}:${candidate}`)));
    if (hash[0] === 0 && hash[1] < limit) {
      form.elements.proof.value = String(candidate);
      form.querySelector('button').disabled = false;
      workStatus.textContent = 'Webbläsarkontrollen är klar.';
      return;
    }
  }
  throw new Error('No proof found');
}

void solve().catch(() => {
  workStatus.textContent = 'Webbläsarkontrollen misslyckades. Ladda om sidan och försök igen.';
});
