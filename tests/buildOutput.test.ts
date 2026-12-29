import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DnrBlockRule, validateDnrRules } from '../src/rules/networkDomains.js';

const distDir = path.resolve(process.cwd(), 'dist');
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

describe('dist build artifacts', () => {
  it('enforces manifest hardening, self-contained bundles, icons, and valid DNR rules', () => {
    const manifestPath = path.join(distDir, 'manifest.json');
    expect(fs.existsSync(manifestPath)).toBe(true);

    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
      version: string;
    };
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      version: string;
      incognito?: string;
      permissions: string[];
      host_permissions: string[];
      icons: Record<string, string>;
      background: { service_worker: string };
      content_scripts: Array<{ js: string[] }>;
      action: { default_popup: string };
      declarative_net_request: { rule_resources: Array<{ path: string }> };
      web_accessible_resources?: unknown;
    };
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.incognito).toBe('not_allowed');
    expect(manifest.host_permissions).toEqual(['http://*/*', 'https://*/*']);
    expect(manifest.permissions).not.toContain('tabs');
    expect(manifest.web_accessible_resources).toBeUndefined();

    const requiredFiles = [
      manifest.background.service_worker,
      ...manifest.content_scripts.flatMap((cs) => cs.js),
      manifest.action.default_popup,
      'logs/index.html',
      ...Object.values(manifest.icons),
      ...manifest.declarative_net_request.rule_resources.map((r) => r.path),
    ];

    for (const relPath of requiredFiles) {
      expect(fs.existsSync(path.join(distDir, relPath)), `Missing dist file: ${relPath}`).toBe(true);
    }

    for (const iconRelPath of Object.values(manifest.icons)) {
      const iconBuf = fs.readFileSync(path.join(distDir, iconRelPath));
      expect(iconBuf.subarray(0, 8).equals(PNG_MAGIC), `Invalid PNG header: ${iconRelPath}`).toBe(
        true,
      );
    }

    for (const bundleName of ['content.js', 'background.js']) {
      const code = fs.readFileSync(path.join(distDir, bundleName), 'utf8');
      expect(/^\s*import\s/m.test(code), `Static import found in ${bundleName}`).toBe(false);
      expect(/\bimport\s+[\w*{]/.test(code), `Import clause found in ${bundleName}`).toBe(false);
      expect(/\bimport\s*\(/.test(code), `Dynamic import found in ${bundleName}`).toBe(false);
      expect(code.includes('react-dom'), `react-dom leaked into ${bundleName}`).toBe(false);
      expect(code.includes('react.transitional.element'), `React leaked into ${bundleName}`).toBe(false);
      expect(code.includes('react.element'), `React leaked into ${bundleName}`).toBe(false);
      expect(code.includes('design-kit'), `design-kit leaked into ${bundleName}`).toBe(false);
      expect(code.includes('--cut-panel'), `design-kit CSS leaked into ${bundleName}`).toBe(false);
      expect(code.includes('jsxDEV'), `React JSX runtime leaked into ${bundleName}`).toBe(false);
    }

    const rules = JSON.parse(
      fs.readFileSync(path.join(distDir, 'rules/ad_rules.json'), 'utf8'),
    ) as DnrBlockRule[];
    expect(() => validateDnrRules(rules)).not.toThrow();
  });
});
