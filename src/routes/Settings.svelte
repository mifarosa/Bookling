<script>
  import { onMount } from 'svelte';
  import { db } from '../lib/db.js';
  import { DEFAULT_GOAL_MIN, getGoalMinutes } from '../lib/habits.js';
  import {
    fetchMe,
    formatBytes,
    getAccount,
    getApiUrl,
    hasBuiltInServer,
    login,
    logout,
    register,
    setApiUrl
  } from '../lib/account.js';
  import { syncNow } from '../lib/sync.js';
  import {
    disableReminder,
    enableReminder,
    getReminder,
    pushSupported
  } from '../lib/reminder.js';

  let languages = $state([]);
  let persisted = $state(null);
  let usage = $state('');
  let saved = $state('');
  let error = $state('');
  let goalMin = $state(DEFAULT_GOAL_MIN);
  let reminderOn = $state(false);
  let reminderTime = $state('20:00');
  let reminderNote = $state('');
  let reminderBusy = $state(false);

  let apiUrl = $state('');
  let account = $state(null); // { email, usedBytes, quotaBytes } when signed in
  let email = $state('');
  let password = $state('');
  let invite = $state('');
  let lastSync = $state(0);
  let syncing = $state(false);
  let syncMsg = $state('');
  let syncErr = $state('');
  let failedBooks = $state([]);
  const builtIn = hasBuiltInServer();

  onMount(async () => {
    await load();
    goalMin = await getGoalMinutes();
    const r = await getReminder();
    reminderOn = r.enabled;
    reminderTime = r.time;
    apiUrl = await getApiUrl();
    lastSync = (await db.settings.get('lastSyncAt'))?.value ?? 0;
    await refreshAccount();
    try {
      persisted = await navigator.storage?.persisted?.();
      const est = await navigator.storage?.estimate?.();
      if (est?.usage != null) usage = (est.usage / 1024 / 1024).toFixed(1) + ' MB';
    } catch {
      // Storage API unavailable.
    }
  });

  async function load() {
    languages = await db.languages.orderBy('name').toArray();
  }

  async function saveLanguage(lang) {
    error = '';
    try {
      const row = $state.snapshot(lang);
      row.name = row.name.trim();
      row.code = row.code.trim();
      row.translateTo = row.translateTo.trim();
      if (!row.name) throw new Error('Dil adı gerekli.');
      if (row.code && !isValidLocale(row.code)) throw new Error(`"${row.code}" geçerli bir dil kodu değil.`);
      if (row.id) await db.languages.put(row);
      else lang.id = await db.languages.add(row);
      saved = row.name;
      setTimeout(() => (saved = ''), 2000);
    } catch (e) {
      error = e.message || String(e);
    }
  }

  function isValidLocale(code) {
    try {
      return Intl.getCanonicalLocales(code).length === 1;
    } catch {
      return false;
    }
  }

  async function removeLanguage(lang) {
    if (!lang.id) {
      languages = languages.filter((l) => l !== lang);
      return;
    }
    if (!confirm(`"${lang.name}" dili silinsin mi?`)) return;
    const books = await db.books.where('languageId').equals(lang.id).count();
    const terms = await db.terms.where('languageId').equals(lang.id).count();
    if (books || terms) {
      error = `${lang.name} dilinde hâlâ ${books} kitap ve ${terms} kelime var; önce onları sil.`;
      return;
    }
    await db.languages.delete(lang.id);
    await load();
  }

  function addLanguage() {
    languages.push({ name: '', code: '', translateTo: 'tr', rightToLeft: false });
  }

  async function saveGoal() {
    await db.settings.put({ key: 'dailyGoalMin', value: Number(goalMin) });
  }

  async function saveReminder() {
    reminderNote = '';
    reminderBusy = true;
    try {
      if (reminderOn) {
        await enableReminder(reminderTime);
        reminderNote = 'Hatırlatma açık ✓';
      } else {
        await disableReminder();
        reminderNote = 'Hatırlatma kapatıldı; sunucuya da iptal bildirildi.';
      }
    } catch (e) {
      reminderOn = false;
      reminderNote = e.message || String(e);
      await disableReminder().catch(() => {});
    } finally {
      reminderBusy = false;
    }
  }

  async function refreshAccount() {
    account = null;
    if (!(await getAccount())) return;
    try {
      account = await fetchMe();
    } catch (e) {
      // Offline: still show who is signed in; an expired session already cleared itself.
      const stored = await getAccount();
      if (stored) account = { email: stored.email, usedBytes: null, quotaBytes: null };
      else syncErr = e.message;
    }
  }

  async function submitAccount(mode) {
    syncErr = syncMsg = '';
    syncing = true;
    try {
      if (!builtIn) await setApiUrl(apiUrl);
      if (mode === 'register') await register(email.trim(), password, invite.trim() || undefined);
      else await login(email.trim(), password);
      password = '';
      await refreshAccount();
      await runSync();
    } catch (e) {
      syncErr = e.message || String(e);
    } finally {
      syncing = false;
    }
  }

  async function runSync() {
    syncErr = '';
    failedBooks = [];
    syncing = true;
    try {
      const r = await syncNow({ onProgress: (m) => (syncMsg = m) });
      lastSync = Date.now();
      failedBooks = r.failed;
      syncMsg = r.downloaded || r.uploaded ? `Eşitlendi: ${r.downloaded} indirildi, ${r.uploaded} yüklendi.` : 'Her şey güncel ✓';
      await refreshAccount();
    } catch (e) {
      syncErr = e.message || String(e);
      syncMsg = '';
      if (e.name === 'AuthError') account = null;
    } finally {
      syncing = false;
    }
  }

  async function signOut() {
    if (!confirm('Çıkış yapılsın mı? Cihazındaki veriler silinmez; sunucudaki kopya da kalır.')) return;
    await logout();
    account = null;
    lastSync = 0;
    syncMsg = '';
    failedBooks = [];
  }

  const fmtTime = (t) => new Date(t).toLocaleString('tr-TR', { dateStyle: 'medium', timeStyle: 'short' });

  async function askPersist() {
    persisted = await navigator.storage?.persist?.();
  }
</script>

<div class="page">
  <h1>Ayarlar</h1>

  <section class="card google">
    <h2>Hesap ve eşitleme</h2>
    {#if account}
      <p class="ok">✓ {account.email} olarak giriş yaptın. Kitapların, ilerlemen ve kelimelerin kendi sunucunla eşitlenir.</p>
      <p class="hint">
        {lastSync ? `Son eşitleme: ${fmtTime(lastSync)}.` : 'Henüz eşitlenmedi.'}
        Kitaptan çıkınca ve uygulama açılınca kendiliğinden eşitlenir.
        {#if account.usedBytes != null}Depolama: {formatBytes(account.usedBytes)} / {formatBytes(account.quotaBytes)}.{/if}
      </p>
      <div class="row">
        <button class="primary" onclick={runSync} disabled={syncing}>{syncing ? 'Eşitleniyor…' : 'Şimdi eşitle'}</button>
        <button class="danger" onclick={signOut}>Çıkış yap</button>
      </div>
    {:else}
      <p class="hint">
        Hesabınla giriş yapınca kitaplığın telefon ve bilgisayar arasında eşitlenir; kitapların sunucuya
        yüklenir, hatırlatmalar da buradan gelir. Hesabın yoksa e-posta ve parolayla kayıt ol.
      </p>
      <form
        class="account-form"
        onsubmit={(e) => {
          e.preventDefault();
          submitAccount('login');
        }}
      >
        {#if !builtIn}
          <label>
            Sunucu adresi
            <input bind:value={apiUrl} type="url" placeholder="https://bookling.alanadin.com" autocomplete="off" />
          </label>
        {/if}
        <label>
          E-posta
          <input bind:value={email} type="email" autocomplete="username" required />
        </label>
        <label>
          Parola
          <input bind:value={password} type="password" autocomplete="current-password" minlength="8" required />
        </label>
        <details>
          <summary class="muted">Davet kodum var</summary>
          <label>
            Davet kodu (sunucu istiyorsa)
            <input bind:value={invite} autocomplete="off" />
          </label>
        </details>
        <div class="row">
          <button class="primary" type="submit" disabled={syncing || (!builtIn && !apiUrl.trim())}>
            {syncing ? 'Bekle…' : 'Giriş yap'}
          </button>
          <button type="button" onclick={() => submitAccount('register')} disabled={syncing || (!builtIn && !apiUrl.trim())}>
            Kayıt ol
          </button>
        </div>
      </form>
    {/if}
    {#if syncMsg}<p class="hint" role="status">{syncMsg}</p>{/if}
    {#each failedBooks as f}<p class="error" role="alert">{f}</p>{/each}
    {#if syncErr}<p class="error" role="alert">{syncErr}</p>{/if}
  </section>

  <section class="card habit">
    <h2>Okuma alışkanlığı</h2>
    <label>
      Günlük hedef
      <select bind:value={goalMin} onchange={saveGoal}>
        {#each [5, 10, 15, 20, 30, 45, 60] as m}
          <option value={m}>{m} dakika</option>
        {/each}
      </select>
    </label>
    {#if pushSupported()}
      <label class="inline">
        <input type="checkbox" bind:checked={reminderOn} onchange={saveReminder} disabled={reminderBusy} />
        Her gün hatırlat
      </label>
      {#if reminderOn}
        <label>
          Saat
          <input type="time" bind:value={reminderTime} onchange={saveReminder} disabled={reminderBusy} />
        </label>
        <p class="hint">
          Bildirim uygulama kapalıyken de gelir (giriş yapmış olman gerekir). O gün hedefini tamamlarsan gönderilmez.
          Kapatırsan ya da bildirim iznini geri alırsan uygulama sunucuya iptali kendisi bildirir.
        </p>
      {/if}
      {#if reminderNote}<p class="hint" role="status">{reminderNote}</p>{/if}
    {:else}
      <p class="hint">Bu tarayıcı bildirimleri desteklemiyor. iPhone'da önce uygulamayı ana ekrana ekle.</p>
    {/if}
  </section>

  <section class="card storage">
    <h2>Depolama</h2>
    <p class="hint">
      Tüm verin yalnızca bu cihazda saklanır. Yedeklemek için Kelimeler sayfasından kelimelerini dışa aktarabilirsin.
    </p>
    <p>
      Kullanılan: <strong>{usage || 'bilinmiyor'}</strong>
    </p>
    {#if persisted}
      <p class="ok">✓ Kalıcı depolama açık; tarayıcı verini kendiliğinden silmez.</p>
    {:else}
      <div class="row">
        <span class="hint">Tarayıcı, yer daraldığında verini silebilir.</span>
        <button onclick={askPersist}>Verimi koru</button>
      </div>
    {/if}
  </section>

  <h2>Diller</h2>
  <p class="hint intro">
    “Çeviri dili”, bir kelimeye dokunduğunda otomatik çevirinin hangi dile yapılacağını belirler
    (ör. Türkçe için <code>tr</code>). Dil kodu ise okunan kitabın dilidir (ör. <code>fr</code>, <code>de</code>, <code>es</code>).
  </p>
  {#if error}<p class="error" role="alert">{error}</p>{/if}

  {#each languages as lang, li (lang.id ?? 'new-' + li)}
    <section class="card lang">
      <div class="fields">
        <label>Dil adı <input bind:value={lang.name} placeholder="ör. Fransızca" /></label>
        <label>Dil kodu <input bind:value={lang.code} placeholder="ör. fr" /></label>
        <label>Çeviri dili <input bind:value={lang.translateTo} placeholder="ör. tr" /></label>
      </div>
      <label class="inline"><input type="checkbox" bind:checked={lang.rightToLeft} /> Sağdan sola yazılır (Arapça, İbranice…)</label>

      <div class="row">
        <button class="danger" onclick={() => removeLanguage(lang)}>Sil</button>
        <span class="spacer"></span>
        <button class="primary" onclick={() => saveLanguage(lang)}>
          {saved && saved === lang.name.trim() ? 'Kaydedildi ✓' : 'Kaydet'}
        </button>
      </div>
    </section>
  {/each}

  <button onclick={addLanguage}>＋ Dil ekle</button>
</div>

<style>
  .lang,
  .google,
  .habit,
  .storage {
    display: grid;
    gap: 0.75rem;
    margin-bottom: 1rem;
  }
  .google h2,
  .google p,
  .habit h2,
  .storage h2,
  .storage p {
    margin: 0;
  }
  .spacer {
    flex: 1;
  }
  .fields {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr));
    gap: 0.75rem;
  }
  .fields input {
    width: 100%;
  }
  .intro {
    margin-bottom: 0.75rem;
  }
  .ok {
    color: #1a7f37;
  }
  @media (prefers-color-scheme: dark) {
    .ok {
      color: #56d364;
    }
  }
  .steps {
    margin: 0.6rem 0;
    padding-left: 1.2rem;
    display: grid;
    gap: 0.4rem;
    font-size: 0.9rem;
  }
  code {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 0 0.25rem;
  }
</style>
