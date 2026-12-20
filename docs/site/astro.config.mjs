// @ts-check
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';
import starlightImageZoom from 'starlight-image-zoom';
import starlightLlmsTxt from 'starlight-llms-txt';

// https://astro.build/config
export default defineConfig({
	// Overridable so the same build works on the downdraft.dev custom domain
	// (base '/') or the default <owner>.github.io/downdraft Pages URL.
	site: process.env.DOCS_SITE || 'https://downdraft.dev',
	base: process.env.DOCS_BASE || '/',
	integrations: [
		starlight({
			title: 'DownDraft — TypeScript App Engine',
			logo: {
				src: './src/assets/logo.svg',
				replacesTitle: true,
			},
			social: [
				{ icon: 'github', label: 'GitHub', href: 'https://github.com/knackstedt/downdraft' },
			],
			customCss: [
				'./src/styles/custom.css',
			],
			sidebar: [
				{
					label: 'Getting Started',
					items: [
						{ label: 'Introduction', slug: 'getting-started/introduction' },
						{ label: 'Installation', slug: 'getting-started/installation' },
						{ label: 'Your First App', slug: 'getting-started/first-app' },
						{ label: 'Development Workflow', slug: 'getting-started/development' },
					],
				},
				{
					label: 'Building Apps',
					items: [
						{ label: 'App Modules & Boot', slug: 'guides/app-modules' },
						{ label: 'Simulation Workers', slug: 'guides/simulation' },
						{ label: 'Input', slug: 'guides/input' },
						{ label: 'Saves & Persistence', slug: 'guides/saves' },
						{ label: 'HTML/CSS UI', slug: 'guides/html-ui' },
						{ label: 'Desktop Applications', slug: 'guides/desktop-apps' },
						{ label: 'Modules', slug: 'guides/modules' },
						{ label: 'Plugins & Mods', slug: 'guides/plugins' },
						{ label: 'Native Modules (Rust)', slug: 'guides/native-modules' },
						{ label: 'Packaging & Distribution', slug: 'guides/packaging' },
						{ label: 'MCP & AI Agents', slug: 'guides/mcp' },
					],
				},
				{
					label: 'Engine Systems',
					items: [
						{ label: 'ECS', slug: 'guides/ecs' },
						{ label: 'Rendering', slug: 'guides/rendering' },
						{ label: 'Physics', slug: 'guides/physics' },
						{ label: 'Animation', slug: 'guides/animation' },
						{ label: 'Audio', slug: 'guides/audio' },
						{ label: 'Particles', slug: 'guides/particles' },
						{ label: 'Visual Debugging', slug: 'guides/visual-debugging' },
					],
				},
				{
					label: 'Architecture',
					items: [
						{ label: 'Process Model', slug: 'architecture/process-model' },
						{ label: 'Native Platform', slug: 'architecture/native-platform' },
						{ label: 'Dev Shell & HMR', slug: 'architecture/dev-shell' },
						{ label: 'Render Pipeline', slug: 'architecture/render-pipeline' },
						{ label: 'SAB Communication', slug: 'architecture/sab-communication' },
						{ label: 'GPU Adapter Policy', slug: 'architecture/gpu-adapter-policy' },
						{ label: 'GPU in Workers', slug: 'architecture/gpu-worker-sharing' },
						{ label: 'GPU Worker Reattach', slug: 'architecture/gpu-worker-reattach' },
						{ label: 'UI Architecture', slug: 'architecture/ui-architecture' },
						{ label: 'Module System', slug: 'architecture/module-system' },
						{ label: 'Packaging Internals', slug: 'architecture/packaging' },
						{ label: 'Native DevTools', slug: 'architecture/devtools' },
						{ label: 'Profiling', slug: 'architecture/profiling' },
						{ label: 'Android (Native Port)', slug: 'architecture/android' },
						{ label: 'Engine Internals', slug: 'architecture/engine-internals' },
						{ label: 'Plugin Internals', slug: 'architecture/plugin-internals' },
						{ label: 'Gaussian Splats', slug: 'architecture/gaussian-splats' },
					],
				},
				{
					label: 'Reference',
					items: [
						{ label: 'CLI Commands', slug: 'reference/cli' },
						{ label: 'Configuration', slug: 'reference/configuration' },
						{ label: 'Packages', slug: 'reference/packages' },
						{ label: 'Testing & Automation', slug: 'reference/testing' },
						{ label: 'Known Limitations', slug: 'reference/limitations' },
						{ label: 'Troubleshooting', slug: 'reference/troubleshooting' },
						{ label: 'Migration: Game → App', slug: 'guides/porting-to-app-surface' },
					],
				},
			],
			editLink: {
				baseUrl: 'https://github.com/knackstedt/downdraft/edit/main/docs/site/',
			},
			lastUpdated: true,
			plugins: [
				starlightImageZoom({ showCaptions: true }),
				starlightLlmsTxt({
					projectName: 'DownDraft Engine',
					description: 'A TypeScript app engine built on a native runtime (winit + wgpu under Bun, Node, or Deno) with in-process automation for tests, tools, and AI agents',
					promote: ['index*']
				}),
			]
		}),
	],
});
