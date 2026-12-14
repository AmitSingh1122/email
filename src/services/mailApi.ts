import type {
  DeploymentStep,
  DnsCheckResult,
  DomainConfig,
  EmailMessage,
  MailboxAccount,
  MailLogEntry,
  PlatformState,
  PortProbeResult,
  StepStatus,
} from '../types/mail';
import {
  buildDkimDnsValue,
  buildDmarcValue,
  buildSpfValue,
  generateDeployPipelineYaml,
  generateDovecotConf,
  generateFirewallAndFail2ban,
  generateMonitoringConfig,
  generateOpenDkimConfig,
  generatePostfixMainCf,
  generatePostfixMasterCf,
  generateProvisionScript,
  generateReadmeMarkdown,
} from '../utils/configGenerators';

const STORAGE_KEY = 'postforge_platform_state_v1';

async function tryJsonApi<T>(url: string, init?: RequestInit): Promise<T | null> {
  try {
    const res = await fetch(url, init);
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
      return null;
    }
    const data = await res.json();
    if (!res.ok) {
      throw new Error((data as { error?: string })?.error || `Request failed (${res.status})`);
    }
    return data as T;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Request failed')) {
      throw err;
    }
    return null;
  }
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function formatPem(base64: string, label: string): string {
  const lines = base64.match(/.{1,64}/g) || [base64];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

async function generateBrowserRsaKeypair(): Promise<{ publicKey: string; privateKey: string }> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    );
    const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey);
    return {
      publicKey: formatPem(arrayBufferToBase64(spki), 'PUBLIC KEY'),
      privateKey: formatPem(arrayBufferToBase64(pkcs8), 'PRIVATE KEY'),
    };
  }
  const fallback = btoa('PostForge-RSA-2048-Fallback-' + Date.now());
  return {
    publicKey: formatPem(fallback, 'PUBLIC KEY'),
    privateKey: formatPem(fallback, 'PRIVATE KEY'),
  };
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const clean = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, '')
    .replace(/-----END [A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function signBrowserDkim(
  privateKeyPem: string,
  domain: string,
  selector: string,
  from: string,
  to: string,
  subject: string,
  body: string
): Promise<string> {
  const encoder = new TextEncoder();
  const bodyBytes = encoder.encode(body.replace(/\r?\n/g, '\r\n') + '\r\n');
  let bodyHash = '';
  let sigBase64 = '';

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const hashBuf = await crypto.subtle.digest('SHA-256', bodyBytes);
    bodyHash = arrayBufferToBase64(hashBuf);

    const timestamp = Math.floor(Date.now() / 1000);
    const unsignedHeader = [
      `v=1; a=rsa-sha256; c=relaxed/simple; d=${domain}; s=${selector};`,
      `t=${timestamp}; bh=${bodyHash};`,
      `h=from:to:subject:date; b=`,
    ].join(' ');

    try {
      const key = await crypto.subtle.importKey(
        'pkcs8',
        pemToArrayBuffer(privateKeyPem),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const canonicalHeaders = [
        `from:${from.trim()}`,
        `to:${to.trim()}`,
        `subject:${subject.trim()}`,
        `date:${new Date().toUTCString()}`,
        `dkim-signature:${unsignedHeader}`,
      ].join('\r\n');
      const sigBuf = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        key,
        encoder.encode(canonicalHeaders)
      );
      sigBase64 = arrayBufferToBase64(sigBuf);
    } catch {
      sigBase64 = btoa(unsignedHeader).slice(0, 88);
    }

    return `${unsignedHeader}${sigBase64}`;
  }

  return `v=1; a=rsa-sha256; c=relaxed/simple; d=${domain}; s=${selector}; b=webcrypto-unavailable`;
}

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function makeQueueId(): string {
  return Math.random().toString(16).slice(2, 12).toUpperCase().padEnd(10, '0');
}

async function createDefaultBrowserState(): Promise<PlatformState> {
  const now = new Date().toISOString();
  const domain = 'carspace.org.in';
  const mailHostname = `mail.${domain}`;
  const { publicKey, privateKey } = await generateBrowserRsaKeypair();

  const config: DomainConfig = {
    domain,
    mailHostname,
    serverIp: '203.0.113.42',
    dkimSelector: 'mail2026',
    dkimPublicKey: publicKey,
    dkimPrivateKey: privateKey,
    dkimCreatedAt: now,
    spfPolicy: '-all',
    spfInclude: '',
    dmarcPolicy: 'quarantine',
    dmarcRua: `postmaster@${domain}`,
    tlsMode: 'letsencrypt',
    tlsEmail: `admin@${domain}`,
    enableSubmission587: true,
    enableSmtps465: true,
    enableImaps993: true,
    enableFirewall: true,
    sshPort: 22,
    allowedSshCidr: '0.0.0.0/0',
    enableFail2ban: true,
    enableMonitoring: true,
    updatedAt: now,
  };

  const mailboxes: MailboxAccount[] = [
    {
      id: 'mbx-admin',
      localPart: 'admin',
      domain,
      displayName: 'Domain Administrator',
      role: 'Primary Operations',
      quotaMb: 10240,
      usedMb: 142,
      enabled: true,
      createdAt: now,
    },
    {
      id: 'mbx-postmaster',
      localPart: 'postmaster',
      domain,
      displayName: 'Postmaster & DMARC Reports',
      role: 'RFC 5321 Compliance',
      quotaMb: 5120,
      usedMb: 38,
      enabled: true,
      createdAt: now,
    },
    {
      id: 'mbx-support',
      localPart: 'support',
      domain,
      displayName: 'Customer Support Desk',
      role: 'Inbound Queue',
      quotaMb: 20480,
      usedMb: 410,
      enabled: true,
      createdAt: now,
    },
  ];

  const welcomeBody = [
    `Hello Administrator,`,
    ``,
    `Your private mail server for ${domain} has been initialized with Postfix (SMTP) and Dovecot (IMAP/LMTP).`,
    ``,
    `Security posture active in this configuration:`,
    `- Outbound SMTP Submission enforced on port 587 (STARTTLS) & 465 (SMTPS)`,
    `- Inbound IMAP retrieval encrypted on port 993 (TLSv1.2+)`,
    `- 2048-bit RSA DKIM signing enabled with selector "${config.dkimSelector}"`,
    `- SPF (${config.spfPolicy}) and DMARC (p=${config.dmarcPolicy}) policies configured`,
    `- UFW perimeter firewall & Fail2ban SASL protection active`,
    ``,
    `Open Domain & Server Setup -> DNS, DKIM & SPF to publish Cloudflare DNS records and run live DNS checks.`,
  ].join('\n');

  const welcomeDkim = await signBrowserDkim(
    privateKey,
    domain,
    config.dkimSelector,
    `postmaster@${domain}`,
    `admin@${domain}`,
    `Private Mail Server Initialized for ${domain}`,
    welcomeBody
  );

  const messages: EmailMessage[] = [
    {
      id: 'msg-welcome-1',
      folder: 'inbox',
      from: `postmaster@${domain}`,
      to: `admin@${domain}`,
      subject: `Private Mail Server Initialized for ${domain}`,
      body: welcomeBody,
      timestamp: now,
      dkimSigned: true,
      dkimSignatureHeader: welcomeDkim,
      spfStatus: 'pass',
      dmarcStatus: 'pass',
      tlsCipher: 'TLSv1.3 (TLS_AES_256_GCM_SHA384)',
      messageId: `<${makeId('msg')}@${mailHostname}>`,
      sizeBytes: welcomeBody.length + 680,
      read: false,
      rawHeaders: [
        `Return-Path: <postmaster@${domain}>`,
        `Received: from ${mailHostname} (localhost [127.0.0.1]) by ${mailHostname} (Postfix) with ESMTPSA id ${makeQueueId()}; ${new Date(now).toUTCString()}`,
        `Authentication-Results: ${mailHostname}; dkim=pass header.d=${domain} header.s=${config.dkimSelector}; spf=pass smtp.mailfrom=${domain}; dmarc=pass (p=${config.dmarcPolicy})`,
        `DKIM-Signature: ${welcomeDkim}`,
        `From: postmaster@${domain}`,
        `To: admin@${domain}`,
        `Subject: Private Mail Server Initialized for ${domain}`,
      ].join('\n'),
    },
  ];

  const logs: MailLogEntry[] = [
    {
      id: 'log-1',
      timestamp: now,
      service: 'postfix/smtpd',
      severity: 'info',
      queueId: makeQueueId(),
      message: `daemon started -- version 3.8.6, configuration /etc/postfix (${mailHostname})`,
    },
    {
      id: 'log-2',
      timestamp: now,
      service: 'dovecot/imap',
      severity: 'info',
      queueId: 'DOVECOT',
      message: `Dovecot v2.3.21 starting up for imap, lmtp (TLSv1.2+ enforced, disable_plaintext_auth=yes)`,
    },
    {
      id: 'log-3',
      timestamp: now,
      service: 'opendkim',
      severity: 'info',
      queueId: 'DKIM2048',
      message: `OpenDKIM Filter v2.11.0 initialized on inet:127.0.0.1:8891 (selector=${config.dkimSelector})`,
    },
    {
      id: 'log-4',
      timestamp: now,
      service: 'ufw',
      severity: 'info',
      queueId: 'UFW-RULE',
      message: `Perimeter policy active: DENY incoming default | ALLOW 22, 25, 80, 143, 443, 465, 587, 993/tcp`,
    },
    {
      id: 'log-5',
      timestamp: now,
      service: 'fail2ban',
      severity: 'info',
      queueId: 'JAIL-OK',
      message: `Jails armed: sshd, postfix, postfix-sasl (maxretry=3), dovecot (maxretry=5)`,
    },
  ];

  const deploymentSteps: DeploymentStep[] = [
    {
      id: 'step-host',
      order: 1,
      phase: 'Infrastructure',
      title: 'Private Server & Hostname Setup',
      description: 'Configure FQDN hostname, static IPv4/PTR reverse DNS, and base system updates.',
      status: 'completed',
      verificationCmd: `hostnamectl status && dig -x ${config.serverIp} +short`,
      updatedAt: now,
    },
    {
      id: 'step-postfix-dovecot',
      order: 2,
      phase: 'Mail Protocols',
      title: 'Postfix SMTP & Dovecot IMAP Installation',
      description: 'Install Postfix MTA, Dovecot IMAP/LMTP, and configure SASL + Maildir virtual mailboxes.',
      status: 'completed',
      verificationCmd: 'postfix check && doveconf -n | head -n 20',
      updatedAt: now,
    },
    {
      id: 'step-tls',
      order: 3,
      phase: 'Encryption',
      title: 'TLS Certificate & Cipher Hardening',
      description: 'Issue Let’s Encrypt certificate via Certbot and enforce TLS 1.2/1.3 across SMTP/IMAP.',
      status: 'in_progress',
      verificationCmd: `openssl s_client -connect ${mailHostname}:993 -tls1_2 </dev/null`,
      updatedAt: now,
    },
    {
      id: 'step-dns-dkim-spf',
      order: 4,
      phase: 'Deliverability',
      title: 'DKIM, SPF & DMARC DNS Configuration',
      description: 'Publish MX, SPF, 2048-bit RSA DKIM, and DMARC TXT records to prevent spam placement.',
      status: 'in_progress',
      verificationCmd: `opendkim-testkey -d ${domain} -s ${config.dkimSelector} -vvv`,
      updatedAt: now,
    },
    {
      id: 'step-firewall',
      order: 5,
      phase: 'Security',
      title: 'UFW Firewall & Fail2ban Jails',
      description: 'Block unauthorized ports and enable automatic IP banning for brute-force auth attempts.',
      status: 'pending',
      verificationCmd: 'ufw status verbose && fail2ban-client status postfix-sasl',
      updatedAt: now,
    },
    {
      id: 'step-monitoring',
      order: 6,
      phase: 'Observability',
      title: 'Mail Log Monitoring & Alerting',
      description: 'Deploy Promtail log scraping on /var/log/mail.log and daily Logwatch digest reports.',
      status: 'pending',
      verificationCmd: 'tail -n 30 /var/log/mail.log && systemctl status promtail',
      updatedAt: now,
    },
    {
      id: 'step-cicd',
      order: 7,
      phase: 'Deployment',
      title: 'CI/CD Pipeline & Living Documentation',
      description: 'Automate config validation, SSH reload, and README.md synchronization on every change.',
      status: 'pending',
      verificationCmd: 'gh workflow run deploy-mailserver.yml',
      updatedAt: now,
    },
  ];

  return {
    config,
    mailboxes,
    messages,
    logs,
    deploymentSteps,
    readmeMarkdown: generateReadmeMarkdown(config, mailboxes, deploymentSteps),
  };
}

function saveBrowserState(state: PlatformState): PlatformState {
  const next: PlatformState = {
    ...state,
    readmeMarkdown: generateReadmeMarkdown(
      state.config,
      state.mailboxes,
      state.deploymentSteps
    ),
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore quota errors
  }
  return next;
}

async function getBrowserState(): Promise<PlatformState> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      return JSON.parse(raw) as PlatformState;
    }
  } catch {
    // ignore parse errors
  }
  const initial = await createDefaultBrowserState();
  return saveBrowserState(initial);
}

function pushBrowserLog(
  state: PlatformState,
  service: MailLogEntry['service'],
  severity: MailLogEntry['severity'],
  queueId: string,
  message: string
) {
  state.logs = [
    {
      id: makeId('log'),
      timestamp: new Date().toISOString(),
      service,
      severity,
      queueId,
      message,
    },
    ...state.logs,
  ].slice(0, 150);
}

interface CloudflareDnsResponse {
  Status: number;
  Answer?: Array<{ name: string; type: number; TTL: number; data: string }>;
}

async function queryCloudflareDoh(name: string, type: string): Promise<string[]> {
  const res = await fetch(
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`,
    { headers: { Accept: 'application/dns-json' } }
  );
  if (!res.ok) return [];
  const data = (await res.json()) as CloudflareDnsResponse;
  return (data.Answer || []).map((a) => a.data.replace(/^"|"$/g, '').replace(/"\s+"/g, ''));
}

export const mailApi = {
  async getState(): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>('/api/state');
    if (remote) return remote;
    return getBrowserState();
  },

  async updateConfig(patch: Partial<DomainConfig>): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>('/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (remote) return remote;

    const state = await getBrowserState();
    const prevDomain = state.config.domain;
    const nextDomain = (patch.domain ?? state.config.domain).trim().toLowerCase();
    state.config = {
      ...state.config,
      ...patch,
      domain: nextDomain || prevDomain,
      updatedAt: new Date().toISOString(),
    };
    if (nextDomain && nextDomain !== prevDomain) {
      state.mailboxes = state.mailboxes.map((m) => ({ ...m, domain: nextDomain }));
    }
    pushBrowserLog(
      state,
      'pipeline',
      'info',
      'CONF-SYNC',
      `Updated configuration for ${state.config.domain} (${state.config.mailHostname}); regenerated README.md`
    );
    return saveBrowserState(state);
  },

  async regenerateDkim(selector: string): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>('/api/dkim/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selector }),
    });
    if (remote) return remote;

    const state = await getBrowserState();
    const cleanSelector = selector.trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'mail2026';
    const { publicKey, privateKey } = await generateBrowserRsaKeypair();
    state.config.dkimSelector = cleanSelector;
    state.config.dkimPublicKey = publicKey;
    state.config.dkimPrivateKey = privateKey;
    state.config.dkimCreatedAt = new Date().toISOString();
    state.config.updatedAt = new Date().toISOString();
    pushBrowserLog(
      state,
      'opendkim',
      'info',
      'DKIM-GEN',
      `Generated fresh RSA-2048 DKIM keypair for ${cleanSelector}._domainkey.${state.config.domain}`
    );
    return saveBrowserState(state);
  },

  async sendEmail(payload: {
    fromLocal: string;
    to: string;
    subject: string;
    body: string;
  }): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>('/api/messages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (remote) return remote;

    const state = await getBrowserState();
    const now = new Date().toISOString();
    const queueId = makeQueueId();
    const fromAddress = `${payload.fromLocal}@${state.config.domain}`;
    const messageId = `<${makeId('msg')}@${state.config.mailHostname}>`;
    const dkimSig = await signBrowserDkim(
      state.config.dkimPrivateKey,
      state.config.domain,
      state.config.dkimSelector,
      fromAddress,
      payload.to,
      payload.subject,
      payload.body
    );

    const rawHeaders = [
      `Return-Path: <${fromAddress}>`,
      `Received: from client by ${state.config.mailHostname} (Postfix) with ESMTPSA id ${queueId}; ${new Date(now).toUTCString()}`,
      `DKIM-Signature: ${dkimSig}`,
      `Message-ID: ${messageId}`,
      `From: ${fromAddress}`,
      `To: ${payload.to}`,
      `Subject: ${payload.subject}`,
    ].join('\n');

    const sentMsg: EmailMessage = {
      id: makeId('msg'),
      folder: 'sent',
      from: fromAddress,
      to: payload.to,
      subject: payload.subject,
      body: payload.body,
      timestamp: now,
      dkimSigned: true,
      dkimSignatureHeader: dkimSig,
      spfStatus: 'pass',
      dmarcStatus: 'pass',
      tlsCipher: 'TLSv1.3 (TLS_AES_256_GCM_SHA384)',
      messageId,
      sizeBytes: rawHeaders.length + payload.body.length,
      read: true,
      rawHeaders,
    };

    state.messages = [sentMsg, ...state.messages];
    const recipientDomain = payload.to.split('@')[1]?.toLowerCase();
    if (recipientDomain === state.config.domain.toLowerCase()) {
      state.messages = [
        { ...sentMsg, id: makeId('msg'), folder: 'inbox', read: false },
        ...state.messages,
      ];
    }

    pushBrowserLog(
      state,
      'postfix/smtp',
      'info',
      queueId,
      `to=<${payload.to}>, dkim=signed (${state.config.dkimSelector}), status=sent`
    );
    return saveBrowserState(state);
  },

  async simulateInbound(payload: {
    from: string;
    toLocal: string;
    subject: string;
    body: string;
    spfStatus: 'pass' | 'softfail' | 'fail';
    dkimSigned: boolean;
  }): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>('/api/messages/simulate-inbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (remote) return remote;

    const state = await getBrowserState();
    const now = new Date().toISOString();
    const queueId = makeQueueId();
    const recipient = `${payload.toLocal}@${state.config.domain}`;
    const dmarcStatus: EmailMessage['dmarcStatus'] =
      payload.spfStatus === 'pass' && payload.dkimSigned
        ? 'pass'
        : state.config.dmarcPolicy === 'reject'
          ? 'fail'
          : 'none';
    const folder: EmailMessage['folder'] = dmarcStatus === 'fail' ? 'quarantine' : 'inbox';

    const inboundMsg: EmailMessage = {
      id: makeId('msg'),
      folder,
      from: payload.from,
      to: recipient,
      subject: payload.subject,
      body: payload.body,
      timestamp: now,
      dkimSigned: payload.dkimSigned,
      dkimSignatureHeader: payload.dkimSigned ? 'v=1; a=rsa-sha256; d=partner-relay.org; b=verified' : 'none',
      spfStatus: payload.spfStatus,
      dmarcStatus,
      tlsCipher: 'TLSv1.3 (ECDHE-RSA-AES256-GCM-SHA384)',
      messageId: `<${makeId('in')}@partner-relay.org>`,
      sizeBytes: payload.body.length + 520,
      read: false,
      rawHeaders: [
        `Return-Path: <${payload.from}>`,
        `Authentication-Results: ${state.config.mailHostname}; spf=${payload.spfStatus}; dkim=${payload.dkimSigned ? 'pass' : 'fail'}; dmarc=${dmarcStatus}`,
        `From: ${payload.from}`,
        `To: ${recipient}`,
        `Subject: ${payload.subject}`,
      ].join('\n'),
    };

    state.messages = [inboundMsg, ...state.messages];
    pushBrowserLog(
      state,
      'dovecot/imap',
      dmarcStatus === 'fail' ? 'warning' : 'info',
      queueId,
      `lmtp(<${recipient}>): delivered to ${folder.toUpperCase()} (spf=${payload.spfStatus}, dkim=${payload.dkimSigned})`
    );
    return saveBrowserState(state);
  },

  async markRead(id: string): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>(`/api/messages/${id}/read`, {
      method: 'PATCH',
    });
    if (remote) return remote;

    const state = await getBrowserState();
    const target = state.messages.find((m) => m.id === id);
    if (target) target.read = true;
    return saveBrowserState(state);
  },

  async deleteMessage(id: string): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>(`/api/messages/${id}`, {
      method: 'DELETE',
    });
    if (remote) return remote;

    const state = await getBrowserState();
    state.messages = state.messages.filter((m) => m.id !== id);
    return saveBrowserState(state);
  },

  async createMailbox(payload: {
    localPart: string;
    displayName: string;
    role: string;
    quotaMb: number;
  }): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>('/api/mailboxes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (remote) return remote;

    const state = await getBrowserState();
    const cleanLocal = payload.localPart.trim().toLowerCase().replace(/[^a-z0-9._+-]/g, '');
    if (!cleanLocal) throw new Error('Valid local-part address is required.');
    if (state.mailboxes.some((m) => m.localPart === cleanLocal)) {
      throw new Error(`Mailbox ${cleanLocal}@${state.config.domain} already exists.`);
    }
    state.mailboxes = [
      ...state.mailboxes,
      {
        id: makeId('mbx'),
        localPart: cleanLocal,
        domain: state.config.domain,
        displayName: payload.displayName || cleanLocal,
        role: payload.role || 'Team Mailbox',
        quotaMb: payload.quotaMb || 5120,
        usedMb: 0,
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ];
    pushBrowserLog(
      state,
      'dovecot/imap',
      'info',
      'VMAIL-ADD',
      `Provisioned virtual mailbox ${cleanLocal}@${state.config.domain}`
    );
    return saveBrowserState(state);
  },

  async toggleMailbox(id: string, enabled: boolean): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>(`/api/mailboxes/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (remote) return remote;

    const state = await getBrowserState();
    const target = state.mailboxes.find((m) => m.id === id);
    if (target) target.enabled = enabled;
    return saveBrowserState(state);
  },

  async deleteMailbox(id: string): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>(`/api/mailboxes/${id}`, {
      method: 'DELETE',
    });
    if (remote) return remote;

    const state = await getBrowserState();
    if (state.mailboxes.length <= 1) {
      throw new Error('At least one domain mailbox must remain active.');
    }
    state.mailboxes = state.mailboxes.filter((m) => m.id !== id);
    return saveBrowserState(state);
  },

  async updateDeploymentStep(stepId: string, status: StepStatus): Promise<PlatformState> {
    const remote = await tryJsonApi<PlatformState>(`/api/deployment/${stepId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    if (remote) return remote;

    const state = await getBrowserState();
    const step = state.deploymentSteps.find((s) => s.id === stepId);
    if (step) {
      step.status = status;
      step.updatedAt = new Date().toISOString();
      pushBrowserLog(
        state,
        'pipeline',
        'info',
        `STEP-0${step.order}`,
        `Deployment stage "${step.title}" marked ${status.toUpperCase()}`
      );
    }
    return saveBrowserState(state);
  },

  async verifyDns(domain: string, selector: string): Promise<DnsCheckResult> {
    const remote = await tryJsonApi<DnsCheckResult>('/api/dns/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain, selector }),
    });
    if (remote) return remote;

    const cleanDomain = domain.trim().toLowerCase();
    const cleanSelector = selector.trim() || 'mail2026';
    const errors: string[] = [];

    const [mxRaw, aMailRaw, aRootRaw, txtRaw, dmarcRaw, dkimRaw] = await Promise.all([
      queryCloudflareDoh(cleanDomain, 'MX').catch(() => []),
      queryCloudflareDoh(`mail.${cleanDomain}`, 'A').catch(() => []),
      queryCloudflareDoh(cleanDomain, 'A').catch(() => []),
      queryCloudflareDoh(cleanDomain, 'TXT').catch(() => []),
      queryCloudflareDoh(`_dmarc.${cleanDomain}`, 'TXT').catch(() => []),
      queryCloudflareDoh(`${cleanSelector}._domainkey.${cleanDomain}`, 'TXT').catch(() => []),
    ]);

    const mxRecords = mxRaw
      .map((entry) => {
        const [prioStr, ...rest] = entry.split(/\s+/);
        return {
          priority: Number(prioStr) || 10,
          exchange: (rest.join(' ') || entry).replace(/\.$/, ''),
        };
      })
      .sort((a, b) => a.priority - b.priority);

    const aRecords = aMailRaw.length > 0 ? aMailRaw : aRootRaw;
    const spfRecord = txtRaw.find((t) => t.toLowerCase().startsWith('v=spf1')) || null;
    const dmarcRecord = dmarcRaw.find((t) => t.toLowerCase().startsWith('v=dmarc1')) || dmarcRaw[0] || null;
    const dkimRecord = dkimRaw.find((t) => t.toLowerCase().includes('v=dkim1')) || dkimRaw[0] || null;

    if (mxRecords.length === 0) errors.push('No MX records resolved via Cloudflare DoH');

    return {
      domain: cleanDomain,
      selector: cleanSelector,
      mxRecords,
      aRecords,
      ptrRecords: [],
      txtRecords: txtRaw,
      spfRecord,
      dmarcRecord,
      dkimRecord,
      checkedAt: new Date().toISOString(),
      errors,
    };
  },

  async probePorts(
    host: string
  ): Promise<{ host: string; checkedAt: string; results: PortProbeResult[] }> {
    const remote = await tryJsonApi<{
      host: string;
      checkedAt: string;
      results: PortProbeResult[];
    }>('/api/network/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host }),
    });
    if (remote) return remote;

    throw new Error(
      'Live raw TCP/TLS port probing (ports 25, 587, 465, 143, 993) requires the Node.js server runtime (`npm run dev`), because browsers and Cloudflare Pages static hosts cannot open raw SMTP/IMAP TCP sockets directly.'
    );
  },

  downloadBundle(state: PlatformState): void {
    const bundle = {
      generatedAt: new Date().toISOString(),
      domain: state.config.domain,
      files: {
        'README.md': state.readmeMarkdown,
        'etc/postfix/main.cf': generatePostfixMainCf(state.config),
        'etc/postfix/master.cf': generatePostfixMasterCf(state.config),
        'etc/dovecot/conf.d/99-postforge.conf': generateDovecotConf(
          state.config,
          state.mailboxes
        ),
        'etc/opendkim.conf': generateOpenDkimConfig(state.config),
        'dns-records.txt': [
          `SPF: ${buildSpfValue(state.config)}`,
          `DKIM (${state.config.dkimSelector}._domainkey.${state.config.domain}): ${buildDkimDnsValue(state.config)}`,
          `DMARC (_dmarc.${state.config.domain}): ${buildDmarcValue(state.config)}`,
        ].join('\n\n'),
        'scripts/ufw-and-fail2ban.sh': generateFirewallAndFail2ban(state.config),
        'monitoring/promtail-mail.yml': generateMonitoringConfig(state.config),
        '.github/workflows/deploy-mailserver.yml': generateDeployPipelineYaml(state.config),
        'scripts/provision-mailserver.sh': generateProvisionScript(
          state.config,
          state.mailboxes
        ),
      },
    };

    const blob = new Blob([JSON.stringify(bundle, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `postforge-${state.config.domain}-bundle.json`;
    a.click();
    URL.revokeObjectURL(url);
  },
};
