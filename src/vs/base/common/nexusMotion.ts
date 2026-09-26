/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// NEXUS PATCH: new file.

/**
 * How everything in Nexus Code moves when it is touched. The source is Animate UI (animate-ui.com,
 * the `@animate-ui` registry reachable through the shadcn MCP server): its components are React and
 * Motion, which nothing here runs, so their values are carried over one for one and played by CSS
 * and the Web Animations API instead. The numbers below are read from the registry's sources and,
 * where a component leaves a transition to Motion's defaults, from Motion's own.
 *
 * Where each interaction comes from:
 *
 * | Interaction in Nexus Code                               | `@animate-ui` item                   | Values                                   |
 * |---------------------------------------------------------|--------------------------------------|------------------------------------------|
 * | Buttons, icon buttons, chips, toggles                   | `primitives-buttons-button`          | hover scale 1.05, tap 0.95, `press`      |
 * | Checkboxes                                              | `primitives-radix-checkbox`          | as a button; the check draws 200ms +200ms |
 * | Switches                                                | `primitives-radix-switch`            | thumb `switchThumb`                      |
 * | Tab strips, segmented controls, the activity bar        | `primitives-animate-tabs`            | indicator `tabs`, panel `tabsPanel`, blur 4px |
 * | Hovered rows of a webview's lists and menus             | `primitives-effects-highlight`       | `highlight`                              |
 * | Rows of the workbench's lists and menus                 | `primitives-effects-highlight`       | the colour fades in over 150ms; the rows |
 * |                                                         |                                      | are recycled or found by index, so the   |
 * |                                                         |                                      | background does not slide between them   |
 * | Menus, pickers, popovers                                | `primitives-radix-dropdown-menu`     | opacity and scale 0.95, 200ms ease-in-out |
 * | A copy button's tick                                    | `components-buttons-copy`            | scale 0, opacity 0.4 and blur 4px, 250ms |
 * | Tooltips                                                | `primitives-radix-tooltip`           | opacity and scale 0.5, `tooltip`         |
 * | Collapsible sections                                    | `primitives-radix-accordion`         | height, opacity, y 20px, 350ms ease-in-out |
 * | Windows over the workbench, confirmations               | `primitives-radix-dialog`            | backdrop 200ms, box blur and scale 0.8, `dialog` |
 * | Progress bars                                           | `primitives-radix-progress`          | `progress`                               |
 * | A panel sliding in from an edge                         | `primitives-radix-sheet`             | from 100% off its edge, `sheet`          |
 *
 * A new interactive element takes its row from this table. When none fits, find the item in the
 * registry, read its values, and add a row here; never a timing of its own.
 */

/**
 * A spring as Motion describes one: a unit mass pulled towards its target.
 */
export interface INexusSpring {
	readonly stiffness: number;
	readonly damping: number;
	readonly mass?: number;
}

/**
 * The springs Animate UI's components use, by what they move.
 */
export const nexusSprings = {
	/** `primitives-effects-highlight`, and the item highlight of `primitives-radix-dropdown-menu`. */
	highlight: { stiffness: 350, damping: 35 },
	/** The indicator of `primitives-animate-tabs`. */
	tabs: { stiffness: 200, damping: 25 },
	/** The panels of `primitives-animate-tabs`. */
	tabsPanel: { stiffness: 300, damping: 30 },
	/** The thumb of `primitives-radix-switch`. */
	switchThumb: { stiffness: 300, damping: 25 },
	/** `primitives-radix-tooltip`. */
	tooltip: { stiffness: 300, damping: 25 },
	/** The box of `primitives-radix-dialog`. */
	dialog: { stiffness: 150, damping: 25 },
	/** `primitives-radix-progress`. */
	progress: { stiffness: 100, damping: 30 },
	/** The panel of `primitives-radix-sheet`, sliding in from its edge. */
	sheet: { stiffness: 150, damping: 22 },
	/** Motion's default for `scale`, which `whileHover` and `whileTap` on every Animate UI button use. */
	press: { stiffness: 550, damping: 30 },
	/** Motion's default for `x` and `y`. */
	move: { stiffness: 500, damping: 25 },
} as const satisfies Record<string, INexusSpring>;

export type NexusSpringName = keyof typeof nexusSprings;

/**
 * Everything else Animate UI's components set that is not a spring.
 */
export const nexusMotion = {
	scale: {
		/** `whileHover` on `primitives-buttons-button`. */
		hover: 1.05,
		/** `whileTap` on `primitives-buttons-button`. */
		tap: 0.95,
		/** Where a menu or popover grows from. */
		menu: 0.95,
		/** Where a tooltip grows from. */
		tooltip: 0.5,
		/** Where a dialog's box grows from. */
		dialog: 0.8,
	},
	/** The blur a dialog arrives out of, and an inactive tab panel sinks into, in px. */
	blur: 4,
	/** A dialog tips in from above: `rotateX` from this many degrees, seen from `perspective` px away. */
	dialogRotate: -20,
	perspective: 500,
	/** How far a collapsible section's content travels as it opens, in px. */
	accordionRise: 20,
	durationMs: {
		/** A menu or popover opening and closing, and a dialog's backdrop. Eased in and out. */
		menu: 200,
		/** A collapsible section opening and closing. */
		accordion: 350,
		/** A checkbox's check drawing itself. */
		check: 200,
		/** Motion's default tween, used for colour and opacity where a component names no transition. */
		tween: 300,
		/** Tailwind's default transition, which Animate UI's styled buttons use for their colours. */
		colors: 150,
		/** A tab's label changing colour as it becomes current (`duration-500 ease-in-out`). */
		tabText: 500,
		/** A copy button's icon turning into its tick, and back (`components-buttons-copy`). */
		copy: 250,
	},
	delayMs: {
		/** A checkbox's check waits for the box to settle before it draws. */
		check: 200,
	},
	easing: {
		/** Motion's default tween curve. */
		tween: 'cubic-bezier(0.25, 0.1, 0.35, 1)',
		/** Motion's `easeInOut`. */
		easeInOut: 'cubic-bezier(0.42, 0, 0.58, 1)',
		/** Motion's `easeOut`. */
		easeOut: 'cubic-bezier(0, 0, 0.58, 1)',
		/** Tailwind's `ease-in-out`, which its colour transitions use. */
		colors: 'cubic-bezier(0.4, 0, 0.2, 1)',
	},
} as const;

/**
 * Where a spring released from 0 with no velocity is at `t` milliseconds, on the way to 1.
 * The same closed forms Motion uses.
 */
export function springPosition(spring: INexusSpring, t: number): number {
	const { ratio, frequency, decay } = physics(spring);
	if (ratio < 1) {
		const angular = frequency * Math.sqrt(1 - ratio * ratio);
		const envelope = Math.exp(-decay * t);
		return 1 - envelope * ((decay / angular) * Math.sin(angular * t) + Math.cos(angular * t));
	}
	if (ratio === 1) {
		return 1 - Math.exp(-frequency * t) * (1 + frequency * t);
	}
	const angular = frequency * Math.sqrt(ratio * ratio - 1);
	const envelope = Math.exp(-decay * t);
	const phase = Math.min(angular * t, 300);
	return 1 - envelope * (decay * Math.sinh(phase) + angular * Math.cosh(phase)) / angular;
}

/**
 * The spring's speed at `t` milliseconds, in distances (0 to 1) per second.
 */
export function springVelocity(spring: INexusSpring, t: number): number {
	const { ratio, frequency, decay } = physics(spring);
	let perMs: number;
	if (ratio < 1) {
		const angular = frequency * Math.sqrt(1 - ratio * ratio);
		perMs = Math.exp(-decay * t) * (frequency * frequency / angular) * Math.sin(angular * t);
	} else if (ratio === 1) {
		perMs = frequency * frequency * t * Math.exp(-frequency * t);
	} else {
		const angular = frequency * Math.sqrt(ratio * ratio - 1);
		const phase = Math.min(angular * t, 300);
		perMs = Math.exp(-decay * t) * (frequency * frequency / angular) * Math.sinh(phase);
	}
	return perMs * 1000;
}

/**
 * How long the spring runs before Motion would call it at rest, in milliseconds. Motion steps a
 * spring through 50ms frames and stops at the first one that is within half a unit of a
 * hundred-unit move and slower than two units a second; this does the same, so a transition here
 * lasts exactly as long as the component it came from.
 */
export function springDuration(spring: INexusSpring): number {
	const restDelta = 0.5 / 100;
	const restSpeed = 2 / 100;
	for (let t = 0; t < MAX_DURATION; t += STEP) {
		if (Math.abs(1 - springPosition(spring, t)) <= restDelta && Math.abs(springVelocity(spring, t)) <= restSpeed) {
			return t;
		}
	}
	return MAX_DURATION;
}

/**
 * The spring as a CSS easing: a `linear()` curve sampled every 10ms, and the duration to play it
 * over. Motion hands WAAPI the same thing.
 */
export function springEasing(spring: INexusSpring): { readonly easing: string; readonly durationMs: number } {
	const durationMs = springDuration(spring);
	const count = Math.max(Math.round(durationMs / 10), 2);
	const points: string[] = [];
	for (let i = 0; i < count; i++) {
		// The last point is 1 exactly: at rest is where the element ends up.
		const value = i === count - 1 ? 1 : springPosition(spring, durationMs * i / (count - 1));
		points.push(String(Math.round(value * 10000) / 10000));
	}
	return { easing: `linear(${points.join(', ')})`, durationMs };
}

/**
 * The CSS custom properties every stylesheet that moves reads, in order. Written into those
 * stylesheets by `build/nexus/motion-tokens.ts`, never by hand.
 */
export function nexusMotionCssVariables(): readonly (readonly [name: string, value: string])[] {
	const variables: [string, string][] = [];
	for (const name of Object.keys(nexusSprings) as NexusSpringName[]) {
		const { easing, durationMs } = springEasing(nexusSprings[name]);
		const property = `--nexus-motion-spring-${kebab(name)}`;
		variables.push([property, easing]);
		variables.push([`${property}-duration`, `${durationMs}ms`]);
	}
	variables.push(['--nexus-motion-scale-hover', String(nexusMotion.scale.hover)]);
	variables.push(['--nexus-motion-scale-tap', String(nexusMotion.scale.tap)]);
	variables.push(['--nexus-motion-scale-menu', String(nexusMotion.scale.menu)]);
	variables.push(['--nexus-motion-scale-tooltip', String(nexusMotion.scale.tooltip)]);
	variables.push(['--nexus-motion-scale-dialog', String(nexusMotion.scale.dialog)]);
	variables.push(['--nexus-motion-blur', `${nexusMotion.blur}px`]);
	variables.push(['--nexus-motion-dialog-rotate', `${nexusMotion.dialogRotate}deg`]);
	variables.push(['--nexus-motion-perspective', `${nexusMotion.perspective}px`]);
	variables.push(['--nexus-motion-accordion-rise', `${nexusMotion.accordionRise}px`]);
	variables.push(['--nexus-motion-duration-menu', `${nexusMotion.durationMs.menu}ms`]);
	variables.push(['--nexus-motion-duration-accordion', `${nexusMotion.durationMs.accordion}ms`]);
	variables.push(['--nexus-motion-duration-check', `${nexusMotion.durationMs.check}ms`]);
	variables.push(['--nexus-motion-duration-tween', `${nexusMotion.durationMs.tween}ms`]);
	variables.push(['--nexus-motion-duration-colors', `${nexusMotion.durationMs.colors}ms`]);
	variables.push(['--nexus-motion-duration-tab-text', `${nexusMotion.durationMs.tabText}ms`]);
	variables.push(['--nexus-motion-duration-copy', `${nexusMotion.durationMs.copy}ms`]);
	variables.push(['--nexus-motion-delay-check', `${nexusMotion.delayMs.check}ms`]);
	variables.push(['--nexus-motion-ease-tween', nexusMotion.easing.tween]);
	variables.push(['--nexus-motion-ease-in-out', nexusMotion.easing.easeInOut]);
	variables.push(['--nexus-motion-ease-out', nexusMotion.easing.easeOut]);
	variables.push(['--nexus-motion-ease-colors', nexusMotion.easing.colors]);
	return variables;
}

const STEP = 50;
const MAX_DURATION = 20_000;

function physics(spring: INexusSpring): { ratio: number; frequency: number; decay: number } {
	const mass = spring.mass ?? 1;
	const ratio = spring.damping / (2 * Math.sqrt(spring.stiffness * mass));
	// Per millisecond, as Motion keeps them.
	const frequency = Math.sqrt(spring.stiffness / mass) / 1000;
	return { ratio, frequency, decay: ratio * frequency };
}

function kebab(name: string): string {
	return name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
}
