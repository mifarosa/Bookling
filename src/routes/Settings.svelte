<script>
  import { onMount } from 'svelte';
  import { db } from '../lib/db.js';
  import { DEFAULT_GOAL_MIN, getGoalMinutes } from '../lib/habits.js';
  import { connect, disconnect, getClientId, hasBuiltInClientId, isConnected, setClientId } from '../lib/google.js';
  import { syncNow } from '../lib/sync.js';
  import { DEFAULT_QUERY, getQuery, setQuery } from '../lib/gmail.js';
  import {
    disableReminder,
    enableReminder,
    getReminder,
    getServerUrl,
    hasBuiltInServer,
    pushSupported,
    setServerUrl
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
  let pushServer = $state('');
  let reminderBusy = $state(false);
  const serverBuiltIn = hasBuiltInServer();

  let clientId = $state('');
  let googleOn = $state(false);
  let lastSync = $state(0);
  let syncing = $state(false);
  let syncMsg = $state('');
  let syncErr = $state('');
  let gmailQuery = $state(DEFAULT_QUERY);
  const builtIn = hasBuiltInClientId();
  const origin = typeof location !== 'undefined' ? location.origin : '';

  onMount(async () => {
    await load();
    goalMin = await getGoalMinutes();
    const r = await getReminder();
    reminderOn = r.enabled;
    reminderTime = r.time;
    pushServer = await getServerUrl();
    clientId = await getClientId();
    googleOn = await isConnected();
    lastSync = (await db.settings.get('lastSyncAt'))?.value ?? 0;
    gmailQuery = await getQuery();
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
        if (!serverBuiltIn) await setServerUrl(pushServer);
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

  async function connectGoogle() {
    syncErr = syncMsg = '';
    syncing = true;
    try {
      if (!builtIn) await setClientId(clientId);
      await connect({ interactive: true });
      googleOn = true;
      await runSync();
    } catch (e) {
      syncErr = e.message || String(e);
    } finally {
      syncing = false;
    }
  }

  async function runSync() {
    syncErr = '';
    syncing = true;
    try {
      const r = await syncNow({ interactive: true, onProgress: (m) => (syncMsg = m) });
      lastSync = Date.now();
      syncMsg = r.downloaded || r.uploaded ? `Eşitlendi: ${r.downloaded} indirildi, ${r.uploaded} yüklendi.` : 'Her şey güncel ✓';
    } catch (e) {
      syncErr = e.message || String(e);
      syncMsg = '';
    } finally {
      syncing = false;
    }
  }

  async function disconnectGoogle() {
    if (!confirm('Google bağlantısı kesilsin mi? Cihazındaki veriler silinmez; Drive\'daki yedek de kalır.')) return;
    await disconnect();
    googleOn = false;
    lastSync = 0;
    syncMsg = '';
  }

  const fmtTime = (t) => new Date(t).toLocaleString('tr-TR', { dateStyle: 'medium', timeStyle: 'short' });

  async function askPersist() {
    persisted = await navigator.storage?.persist?.();
  }
</script>

<div class="page">
  <h1>Ayarlar</h1>

  <section class="card google">
    <h2>Google ile her yerden oku</h2>
    {#if googleOn}
      <p class="ok">✓ Bağlı. Kitapların, ilerlemen ve kelimelerin Drive'ındaki gizli Bookling klasörüyle eşitlenir.</p>
      <p class="hint">
        {lastSync ? `Son eşitleme: ${fmtTime(lastSync)}` : 'Henüz eşitlenmedi.'}
        Kitaptan çıkınca ve uygulama açılınca kendiliğinden eşitlenir.
      </p>
      <div class="row">
        <button class="primary" onclick={runSync} disabled={syncing}>{syncing ? 'Eşitleniyor…' : 'Şimdi eşitle'}</button>
        <button class="danger" onclick={disconnectGoogle}>Bağlantıyı kes</button>
      </div>
      <label>
        Gmail arama sorgusu (içe aktarırken)
        <input bind:value={gmailQuery} onchange={() => setQuery(gmailQuery)} />
        <span class="hint">Örn. <code>label:bookling has:attachment</code> yazarak yalnızca etiketlediğin e-postaları getir.</span>
      </label>
    {:else}
      <p class="hint">
        Google hesabınla bağlanınca kitaplığın telefon ve bilgisayar arasında eşitlenir, Gmail'e
        gönderdiğin EPUB'ları da tek dokunuşla kitaplığına alabilirsin. Veriler yalnızca kendi
        Drive'ında durur; benim bir sunucum yok.
      </p>
      {#if !builtIn}
        <label>
          Google Client ID
          <input bind:value={clientId} placeholder="123456-abc.apps.googleusercontent.com" autocomplete="off" />
        </label>
      {/if}
      <button class="primary" onclick={connectGoogle} disabled={syncing || (!builtIn && !clientId.trim())}>
        {syncing ? 'Bağlanıyor…' : 'Google ile bağlan'}
      </button>
      {#if !builtIn}
        <details>
          <summary class="muted">Client ID nasıl alınır? (bir kerelik, ~5 dk)</summary>
          <ol class="steps">
            <li><a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener">Google Cloud</a>'da yeni bir proje oluştur.</li>
            <li>“APIs &amp; Services → Library”den <strong>Google Drive API</strong> ve <strong>Gmail API</strong>'yi etkinleştir.</li>
            <li>“OAuth consent screen”: tür <em>External</em>, uygulamayı “Testing” modunda bırak ve <strong>kendi Gmail adresini “Test users”a ekle</strong>.</li>
            <li>“Credentials → Create credentials → OAuth client ID”: tür <em>Web application</em>. “Authorized JavaScript origins”e <code>{origin}</code> ekle.</li>
            <li>Oluşan Client ID'yi buraya yapıştır. (Client secret gerekmez.)</li>
          </ol>
          <p class="hint">
            Not: Gmail izni “kısıtlı” sayıldığı için uygulama Test modundayken Google giriş sırasında
            “doğrulanmamış uygulama” uyarısı gösterir; kendi hesabın için “Devam”la geçebilirsin.
            Test modunda izin yaklaşık 7 günde bir yenilenir.
          </p>
        </details>
      {/if}
    {/if}
    {#if syncMsg}<p class="hint" role="status">{syncMsg}</p>{/if}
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
      {#if !serverBuiltIn}
        <label>
          Hatırlatma sunucusu adresi
          <input bind:value={pushServer} placeholder="https://bookling-push.<hesabın>.workers.dev" autocomplete="off" />
        </label>
      {/if}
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
          Bildirim uygulama kapalıyken de gelir. O gün hedefini tamamlarsan gönderilmez. Kapatırsan ya da
          bildirim iznini geri alırsan uygulama sunucuya iptali kendisi bildirir.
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
