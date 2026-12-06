/**
 * Regency → Drive, with a daily report
 * ------------------------------------
 * Saves every Regency document to Drive and emails a short daily summary of
 * which policies activated, so nothing reaches the CRM late.
 *
 * This exists because one did: Sharifah Scarth's policy activated on 31 Jul and
 * was only noticed by chance. The catch-up run had already happened, and no
 * trigger was installed, so nothing was watching.
 *
 * INSTALL (the trigger is the part that matters — without it nothing runs)
 *   1. script.google.com → New project, paste this in, save
 *   2. Run `backfillAll` once, approve the permission prompt
 *   3. Triggers (clock icon) → Add Trigger:
 *        function: dailyCheck
 *        event source: Time-driven
 *        type: Day timer, 7am–8am
 *   4. Optional second trigger on `saveRegencyAttachments`, Hour timer, if you
 *      want documents in Drive within the hour rather than by morning.
 *
 * Re-running is always safe: a Gmail label marks each processed thread, and
 * files are matched by name before saving.
 */

const FOLDER_NAME = 'Regency CRM Documents';
const DONE_LABEL = 'crm/saved-to-drive';
const REPORT_TO = Session.getActiveUser().getEmail();

const SEARCH = 'from:regencyforexpats.com has:attachment -label:' + DONE_LABEL;
const ACTIVATION_SUBJECT = 'Health Plan Has Been Activated';

/* ------------------------------------------------------------------ *
 * Daily entry point: save anything new, sync it to the CRM, then report.
 * ------------------------------------------------------------------ */
function dailyCheck() {
  const result = saveRegencyAttachments();

  // A sync failure must not take the report down with it. Supabase pauses
  // free projects after a week idle; the push then threw, dailyCheck died
  // before sendReport_, and the digest simply stopped arriving. Twenty days
  // and eight activations went by before anyone noticed — the silence was
  // the only symptom.
  let synced;
  try {
    synced = syncActivationsToCrm(60);
  } catch (e) {
    synced = {
      pushed: 0, unreadable: 0, misconfigured: true,
      problems: ['CRM sync FAILED: ' + e.message
                 + ' — documents are still being filed to Drive, but nothing is'
                 + ' reaching the CRM. If the Supabase project is paused, restore'
                 + ' it and run syncNow to catch up.'],
    };
    Logger.log('CRM sync failed: %s', e.message);
  }

  const activations = findRecentActivations(1);
  sendReport_(result, activations, synced);
}

/** Policies activated in the last `days` days, newest first. */
function findRecentActivations(days) {
  const threads = GmailApp.search(
    'from:regencyforexpats.com subject:"' + ACTIVATION_SUBJECT + '" newer_than:' + days + 'd',
    0, 50);

  const out = [];
  threads.forEach(function (thread) {
    thread.getMessages().forEach(function (msg) {
      if (msg.getSubject().indexOf(ACTIVATION_SUBJECT) === -1) return;
      out.push({
        policy: extractPolicyNumber_(msg.getSubject()) || '(no policy number)',
        client: extractClientName_(msg.getPlainBody()) || '(name not found)',
        date: msg.getDate(),
      });
    });
  });
  return out;
}

function sendReport_(result, activations, synced) {
  // Stay quiet on days when nothing happened — a report that always arrives
  // stops being read. A failure, or a sync that cannot run at all, is never a
  // quiet day.
  const failures = result.failures || [];
  const broken = synced && (synced.misconfigured || synced.problems.length);
  if (!activations.length && !result.saved && !failures.length && !broken) return;

  let body = 'Regency daily check\n\n';

  if (synced && synced.misconfigured) {
    body += '*** THE CRM SYNC IS NOT RUNNING ***\n';
    body += 'Documents are still being filed to Drive, but nothing is reaching\n';
    body += 'the CRM, so no client will appear on the dashboard. Open the Apps\n';
    body += 'Script project and run checkSetup to see what is missing.\n\n';
  }

  if (activations.length) {
    body += activations.length + ' policy activation(s) in the last 24 hours:\n\n';
    activations.forEach(function (a) {
      body += '  • ' + a.client + '\n';
      body += '    ' + a.policy + '\n';
      body += '    activated ' + Utilities.formatDate(a.date, Session.getScriptTimeZone(), 'dd MMM yyyy HH:mm') + '\n\n';
    });
    body += 'These are waiting in the CRM dashboard under "From Regency".\n';
    body += 'Check the figures against the certificate, then press Import.\n';
    body += 'The email date is NOT the policy start date.\n\n';
  } else {
    body += 'No new activations.\n\n';
  }

  body += 'Documents saved to Drive this run: ' + result.saved + '\n';
  body += 'Already present, skipped: ' + result.skipped + '\n';
  body += 'Folder: ' + FOLDER_NAME + '\n';

  if (synced) {
    body += '\nSynced to the CRM: ' + synced.pushed + ' certificate(s) parsed';
    body += ', ' + synced.unreadable + ' unreadable.\n';
    if (synced.problems.length) {
      synced.problems.forEach(function (p) { body += '  ! ' + p + '\n'; });
    }
  }

  if (failures.length) {
    body += '\n' + failures.length + ' FILE(S) FAILED TO SAVE:\n';
    failures.forEach(function (f) { body += '  • ' + f + '\n'; });
    body += '\nThese threads were left unlabelled and will be retried on the\n';
    body += 'next run. If they keep failing, check Drive storage quota.\n';
  }

  MailApp.sendEmail({
    to: REPORT_TO,
    subject: (synced && synced.misconfigured)
      ? 'Regency: THE CRM SYNC IS NOT RUNNING'
      : failures.length
      ? 'Regency: ' + failures.length + ' document(s) FAILED to save'
      : activations.length
        ? 'Regency: ' + activations.length + ' new policy activation(s)'
        : 'Regency daily check',
    body: body,
  });
}

/* ------------------------------------------------------------------ *
 * Saving attachments
 * ------------------------------------------------------------------ */
function saveRegencyAttachments() {
  const folder = getOrCreateFolder_(FOLDER_NAME);
  const label = getOrCreateLabel_(DONE_LABEL);

  // Capped per run so a backlog can't hit the execution time limit; the
  // trigger works through the remainder next time.
  const threads = GmailApp.search(SEARCH, 0, 50);
  let saved = 0;
  let skipped = 0;
  const failures = [];

  threads.forEach(function (thread) {
    // The label is what stops a thread being looked at again, so it is only
    // safe to apply once every attachment is genuinely on disk. Labelling
    // first meant one transient Drive error retired the thread for good:
    // John Clayton (18 Aug) and Anthony Priestly (19 Aug) were both marked
    // saved with nothing in the folder, and nothing ever retried them.
    let threadOk = true;

    thread.getMessages().forEach(function (message) {
      message.getAttachments().forEach(function (attachment) {
        const name = attachment.getName();
        if (!isWorthSaving_(name, attachment.getContentType())) return;

        // Prefix with the policy number so files sort sensibly and can be
        // matched back to a client later.
        const policy = extractPolicyNumber_(message.getSubject());
        const filename = policy ? policy.replace(/\//g, '-') + ' - ' + name : name;

        if (folder.getFilesByName(filename).hasNext()) {
          skipped++;
          return;
        }

        try {
          folder.createFile(attachment.copyBlob()).setName(filename);
          // Trust the folder, not the return value — confirm it is really there.
          if (!folder.getFilesByName(filename).hasNext()) {
            throw new Error('file not found in folder after write');
          }
          saved++;
        } catch (e) {
          threadOk = false;
          failures.push(filename + ' — ' + e.message);
          Logger.log('FAILED %s: %s', filename, e.message);
        }
      });
    });

    if (threadOk) thread.addLabel(label);
  });

  Logger.log('Saved %s file(s), skipped %s, failed %s, across %s thread(s).',
    saved, skipped, failures.length, threads.length);
  return { saved: saved, skipped: skipped, failures: failures, threads: threads.length };
}

/**
 * Keep real documents; drop signature images and the generic brochure.
 *
 * The extension decides, not the MIME type. Somewhere between 13 and 18 Aug
 * 2026 Regency's mail system started labelling its PDFs
 * application/octet-stream, and a strict `!== 'application/pdf'` test threw
 * away three certificates without recording anything — the run still reported
 * a clean "saved 0, failed 0". A sender's Content-Type header is a hint, so
 * accept either signal.
 */
function isWorthSaving_(name, mimeType) {
  const n = (name || '').toLowerCase();
  if (n.slice(-4) !== '.pdf' && mimeType !== 'application/pdf') return false;
  if (n.indexOf('brochure') !== -1) return false;
  if (/^image\d+\./.test(n)) return false;
  return true;
}

/** "…Activated! RIH/2026/ES/34141145" → the policy number. */
function extractPolicyNumber_(subject) {
  const m = (subject || '').match(/RIH\/\d{4}\/[A-Z0-9]+\/\d+/);
  return m ? m[0] : null;
}

/** "Dear Donald Doherty," → "Donald Doherty". */
function extractClientName_(body) {
  const m = (body || '').match(/Dear\s+([^,\n]+),/);
  return m ? m[1].trim() : null;
}

function getOrCreateFolder_(name) {
  const existing = DriveApp.getFoldersByName(name);
  return existing.hasNext() ? existing.next() : DriveApp.createFolder(name);
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

/**
 * One-off catch-up across the whole history. Run manually once; the triggers
 * handle everything after that.
 */
function backfillAll() {
  const label = getOrCreateLabel_(DONE_LABEL);
  const threads = GmailApp.search('from:regencyforexpats.com has:attachment', 0, 200);
  Logger.log('Backfilling %s thread(s)…', threads.length);
  threads.forEach(function (t) { t.removeLabel(label); });
  saveRegencyAttachments();
}

/**
 * Un-retire recent threads so the next run picks them up again. Use this when
 * a thread was labelled as saved but its documents are not in the folder —
 * lighter than backfillAll, which re-checks the entire history.
 */
function retryRecent(days) {
  const label = getOrCreateLabel_(DONE_LABEL);
  const threads = GmailApp.search(
    'from:regencyforexpats.com has:attachment newer_than:' + (days || 30) + 'd', 0, 100);
  threads.forEach(function (t) { t.removeLabel(label); });
  Logger.log('Cleared the label on %s thread(s); re-saving now…', threads.length);
  const result = saveRegencyAttachments();
  Logger.log('Saved %s, skipped %s, failed %s.',
    result.saved, result.skipped, (result.failures || []).length);
  return result;
}

/* ------------------------------------------------------------------ *
 * Sync to the CRM
 *
 * Reads each Certificate of Insurance and pushes what it says into the
 * inbound_activations table, where a person reviews it before importing.
 * Nothing here creates a client — Regency's figures have needed correcting
 * before, so the parse is always shown before it becomes money.
 *
 * SETUP (once): Project Settings → Script Properties, add
 *     SUPABASE_URL          https://ywhlsbwmwvddzxvixusf.supabase.co
 *     SUPABASE_SERVICE_KEY  (Supabase → Settings → API → service_role)
 *   The service key bypasses row-level security, so it belongs in Script
 *   Properties and nowhere else — never in this file, never in the repo.
 *
 *   Then run checkSetup. It proves each link in the chain and names whichever
 *   one is broken, rather than leaving you to guess.
 * ------------------------------------------------------------------ */

/** @return {{pushed:number, unreadable:number, problems:string[]}} */
function syncActivationsToCrm(days) {
  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('SUPABASE_URL');
  const key = props.getProperty('SUPABASE_SERVICE_KEY');
  if (!url || !key) {
    // Loud on purpose. This returned quietly once and the sync sat dead for
    // four weeks while the daily mail kept reporting a healthy run.
    Logger.log('SUPABASE_URL / SUPABASE_SERVICE_KEY not set — skipping CRM sync.');
    return {
      pushed: 0,
      unreadable: 0,
      misconfigured: true,
      problems: ['SUPABASE_URL / SUPABASE_SERVICE_KEY missing from Script Properties — '
                 + 'nothing has been sent to the CRM. Run checkSetup for details.'],
    };
  }

  const folder = getOrCreateFolder_(FOLDER_NAME);
  const threads = GmailApp.search(
    'from:regencyforexpats.com subject:"' + ACTIVATION_SUBJECT + '" newer_than:' + (days || 60) + 'd',
    0, 50);

  let rows = [];   // reassigned below once de-duplicated
  const problems = [];
  let unreadable = 0;

  threads.forEach(function (thread) {
    thread.getMessages().forEach(function (msg) {
      const policy = extractPolicyNumber_(msg.getSubject());
      if (!policy) return;

      // The certificate was filed under "<policy with dashes> - Certificate…".
      const prefix = policy.replace(/\//g, '-') + ' - Certificate';
      let file = null;
      const it = folder.getFiles();
      while (it.hasNext()) {
        const f = it.next();
        if (f.getName().indexOf(prefix) === 0) { file = f; break; }
      }
      if (!file) {
        unreadable++;
        problems.push(policy + ': certificate not in Drive yet');
        return;
      }

      let text;
      try {
        text = pdfToText_(file);
      } catch (e) {
        unreadable++;
        problems.push(policy + ': could not read the PDF (' + e.message + ')');
        return;
      }

      const parsed = parseCertificate_(text);
      if (parsed.warnings.length) {
        problems.push(policy + ': ' + parsed.warnings.join('; '));
      }

      rows.push({
        policy_number: policy,
        // "Dear David Segal," in the email body is the more dependable of the
        // two — it survives the PDF conversion that mangles the certificate's
        // layout. The certificate is the fallback, not the first choice.
        client_name: extractClientName_(msg.getPlainBody()) || parsed.client,
        plan_name: parsed.plan,
        commencement_date: parsed.commencement,
        premium: parsed.premium,
        currency: 'USD',
        frequency: parsed.frequency,
        // The activation email is the evidence the premium was paid.
        email_date: Utilities.formatDate(msg.getDate(), Session.getScriptTimeZone(), 'yyyy-MM-dd'),
        source_file_id: file.getId(),
        raw_text: text.slice(0, 8000),
        parse_warnings: parsed.warnings,
      });
    });
  });

  /**
   * One row per policy, newest wins.
   *
   * Postgres refuses an upsert whose batch names the same conflict target
   * twice — "ON CONFLICT DO UPDATE command cannot affect row a second time" —
   * and the whole push 500s. Regency resends a certificate when it is revised,
   * which puts a second message with the same policy number in the thread;
   * William Mitchell's revision on 30 Nov killed every sync for six days.
   * The newest message is kept, so a revision supersedes what it revises.
   */
  const byPolicy = {};
  rows.forEach(function (r) {
    const seen = byPolicy[r.policy_number];
    if (!seen || String(r.email_date) >= String(seen.email_date)) {
      byPolicy[r.policy_number] = r;
    }
  });
  const deduped = Object.keys(byPolicy).map(function (k) { return byPolicy[k]; });
  if (deduped.length !== rows.length) {
    Logger.log('Collapsed %s row(s) to %s after de-duplicating by policy number.',
      rows.length, deduped.length);
  }
  rows = deduped;

  if (!rows.length) {
    Logger.log('Nothing to sync.');
    return { pushed: 0, unreadable: unreadable, problems: problems };
  }

  // merge-duplicates upserts on the policy_number unique key, so re-running is
  // safe. ignore_duplicates would leave a corrected parse unapplied.
  const res = UrlFetchApp.fetch(url + '/rest/v1/inbound_activations?on_conflict=policy_number', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    payload: JSON.stringify(rows),
    muteHttpExceptions: true,
  });

  const code = res.getResponseCode();
  if (code >= 300) {
    // A row already imported must never be dragged back to 'new', so the
    // upsert deliberately does not send `status`. A failure here is loud.
    throw new Error('Supabase rejected the sync (' + code + '): ' + res.getContentText());
  }

  Logger.log('Synced %s certificate(s) to the CRM; %s unreadable.', rows.length, unreadable);
  return { pushed: rows.length, unreadable: unreadable, problems: problems };
}

/**
 * Text out of a PDF, via a throwaway Google Doc conversion — the only way
 * Apps Script can read one.
 *
 * This calls the Drive REST API directly rather than the Drive advanced
 * service, so there is nothing to switch on in the editor. Enabling that
 * service was a setup step that silently never happened, and the sync sat
 * dead for four weeks as a result. The OAuth token DriveApp already holds is
 * enough; one less thing to forget is worth the extra few lines.
 */
function pdfToText_(file) {
  const token = ScriptApp.getOAuthToken();
  const auth = { Authorization: 'Bearer ' + token };

  // Copying a PDF with a Docs target mime type converts it.
  const res = UrlFetchApp.fetch(
    'https://www.googleapis.com/drive/v3/files/' + file.getId() + '/copy?supportsAllDrives=true',
    {
      method: 'post',
      contentType: 'application/json',
      headers: auth,
      payload: JSON.stringify({
        name: 'tmp-parse-' + file.getId(),
        mimeType: 'application/vnd.google-apps.document',
      }),
      muteHttpExceptions: true,
    });

  if (res.getResponseCode() >= 300) {
    throw new Error('Drive conversion failed (' + res.getResponseCode() + '): ' + res.getContentText());
  }
  const docId = JSON.parse(res.getContentText()).id;

  try {
    return DocumentApp.openById(docId).getBody().getText();
  } finally {
    // Never leave scratch files behind, even if reading threw.
    UrlFetchApp.fetch(
      'https://www.googleapis.com/drive/v3/files/' + docId + '?supportsAllDrives=true',
      { method: 'delete', headers: auth, muteHttpExceptions: true });
  }
}

/** Pull the fields the CRM needs out of a Certificate of Insurance. */
function parseCertificate_(text) {
  const warnings = [];
  const t = String(text || '').replace(/ /g, ' ');

  function grab(re, label) {
    const m = t.match(re);
    if (!m) { warnings.push('no ' + label); return null; }
    return m[1].trim();
  }

  const plan = grab(/Plan Name:\s*(.+)/, 'plan name');

  // Converting the PDF through Google Docs does not preserve the certificate's
  // layout: the "Policyholder:" label sometimes lands on the name's line and
  // sometimes on its own. Taking the text before "(Main Point of Contact)"
  // therefore captured the label itself. Strip the label, then reject whatever
  // is left if it is plainly not a name — the caller falls back to the
  // "Dear <name>," in the activation email, which has always been reliable.
  let client = grab(/([^\n]*?)\s*\(Main Point of Contact\)/, 'policyholder name');
  if (client) {
    client = client.replace(/^.*Policyholder:\s*/i, '').trim();
    if (!client || /^policyholder/i.test(client) || client.length < 2) {
      client = null;
      warnings.push('policyholder name not readable from the certificate');
    }
  }
  const rawDate = grab(/Commencement Date:\s*(\d{1,2}\s+\w{3,}\s+\d{4})/, 'commencement date');
  const rawFreq = grab(/Payment Frequency:\s*([A-Za-z-]+)/, 'payment frequency');
  const rawPrem = grab(/TOTAL PREMIUM:\s*US\$?\s*([\d,]+\.\d{2})/, 'total premium');

  return {
    plan: plan,
    client: client,
    commencement: rawDate ? isoDate_(rawDate) : null,
    frequency: rawFreq ? frequencyCode_(rawFreq) : null,
    premium: rawPrem ? Number(rawPrem.replace(/,/g, '')) : null,
    warnings: warnings,
  };
}

/** "25 Aug 2026" → "2026-08-25". */
function isoDate_(s) {
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
                   jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const m = s.match(/(\d{1,2})\s+(\w{3})\w*\s+(\d{4})/);
  if (!m) return null;
  const mi = months[m[2].toLowerCase()];
  if (mi === undefined) return null;
  return Utilities.formatDate(new Date(Number(m[3]), mi, Number(m[1])),
    Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/**
 * "Annually" → "annual", matching the pay_frequency enum.
 *
 * Matched anywhere in the string, not just at the start: Regency writes
 * half-yearly as "Half-yearly", which an `indexOf(...) === 0` test on "semi"
 * missed entirely — Yopie Irawan's certificate parsed with no frequency at
 * all. Half is checked before year, or "Half-yearly" resolves to annual.
 */
function frequencyCode_(s) {
  const n = String(s || '').toLowerCase();
  if (n.indexOf('month') !== -1) return 'monthly';
  if (n.indexOf('quarter') !== -1) return 'quarterly';
  if (n.indexOf('semi') !== -1 || n.indexOf('half') !== -1 || n.indexOf('bi-annual') !== -1) {
    return 'semi_annual';
  }
  if (n.indexOf('annual') !== -1 || n.indexOf('year') !== -1) return 'annual';
  return null;
}

/**
 * Check every moving part and say which one is broken.
 *
 * Run this first whenever the CRM is missing clients. It writes nothing and
 * changes nothing — it only proves each link in the chain: credentials
 * present, Supabase reachable, the table writable, and a real PDF readable.
 */
function checkSetup() {
  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('SUPABASE_URL');
  const key = props.getProperty('SUPABASE_SERVICE_KEY');
  const out = [];
  let ok = true;

  function step(label, passed, detail) {
    if (!passed) ok = false;
    out.push((passed ? '  OK   ' : '  FAIL ') + label + (detail ? ' — ' + detail : ''));
  }

  step('SUPABASE_URL set', !!url, url ? url : 'add it under Project Settings → Script Properties');
  step('SUPABASE_SERVICE_KEY set', !!key,
       key ? 'ends …' + key.slice(-6) : 'add it under Project Settings → Script Properties');

  if (url && key) {
    // A HEAD against the table proves the URL, the key and the grants at once.
    const res = UrlFetchApp.fetch(url + '/rest/v1/inbound_activations?select=id&limit=1', {
      headers: { apikey: key, Authorization: 'Bearer ' + key },
      muteHttpExceptions: true,
    });
    step('Supabase reachable and table readable', res.getResponseCode() < 300,
         'HTTP ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 120));
  }

  // Prove PDF reading against a certificate that is actually in the folder.
  try {
    const folder = getOrCreateFolder_(FOLDER_NAME);
    const it = folder.getFiles();
    let sample = null;
    while (it.hasNext()) {
      const f = it.next();
      if (f.getName().indexOf('Certificate') !== -1) { sample = f; break; }
    }
    if (!sample) {
      step('PDF reading', false, 'no certificate in "' + FOLDER_NAME + '" to test with');
    } else {
      const text = pdfToText_(sample);
      const parsed = parseCertificate_(text);
      step('PDF reading', text.length > 200, sample.getName());
      // The name is deliberately not part of the pass/fail here: the sync takes
      // it from the activation email, and only falls back to the certificate.
      step('Certificate parsing', !!parsed.premium && !!parsed.commencement,
           'premium ' + parsed.premium + ', starts ' + parsed.commencement
           + ', ' + (parsed.frequency || 'frequency?')
           + ', name from certificate: ' + (parsed.client || '(taken from the email instead)'));
    }
  } catch (e) {
    step('PDF reading', false, e.message);
  }

  Logger.log('Setup check\n' + out.join('\n')
    + '\n\n' + (ok ? 'All good — run syncNow.' : 'Fix the FAIL lines above, then run checkSetup again.'));
  return ok;
}

/** Sync on demand, further back than the daily run looks. */
function syncNow() {
  const r = syncActivationsToCrm(180);
  Logger.log('Pushed %s, unreadable %s.', r.pushed, r.unreadable);
  r.problems.forEach(function (p) { Logger.log('  ! %s', p); });
  return r;
}

/**
 * Diagnostic: show exactly what Gmail reports for each recent activation.
 *
 * On 27 Aug a run logged "saved 0, skipped 6, failed 0" while three
 * certificates were plainly missing. Zero failures means those attachments
 * never reached the save step, so the filter dropped them — most likely on
 * content type. This prints the raw name, type and size so the filter can be
 * matched to reality instead of guessed at.
 */
function debugAttachments() {
  const threads = GmailApp.search(
    'from:regencyforexpats.com subject:"' + ACTIVATION_SUBJECT + '" newer_than:20d', 0, 10);
  Logger.log('Found %s thread(s)', threads.length);

  threads.forEach(function (t) {
    t.getMessages().forEach(function (m) {
      const atts = m.getAttachments();
      Logger.log('--- %s | %s attachment(s)', m.getSubject(), atts.length);
      atts.forEach(function (a) {
        Logger.log('    "%s" | type=%s | %s bytes | worthSaving=%s',
          a.getName(), a.getContentType(), a.getSize(),
          isWorthSaving_(a.getName(), a.getContentType()));
      });
    });
  });
}

/** Check the last 30 days and report — useful to confirm nothing was missed. */
function reportLast30Days() {
  const activations = findRecentActivations(30);
  Logger.log('%s activation(s) in the last 30 days:', activations.length);
  activations.forEach(function (a) {
    Logger.log('  %s — %s (%s)', a.client, a.policy,
      Utilities.formatDate(a.date, Session.getScriptTimeZone(), 'dd MMM yyyy'));
  });
  return activations;
}
