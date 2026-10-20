/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../browser/dom.js';
import { mainWindow } from '../../../../browser/window.js';
import { accordionEnter, accordionExit, markArriving, markLeaving, popoverEnter, removeWithDialogExit, removeWithExit, springAnimate, tooltipExit } from '../../../../browser/ui/nexusMotion/nexusMotion.js';
import { SlidingIndicator } from '../../../../browser/ui/nexusMotion/slidingIndicator.js';
import { Radio } from '../../../../browser/ui/radio/radio.js';
import { nexusSprings } from '../../../../common/nexusMotion.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../common/utils.js';

suite('Nexus Motion (browser)', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();
	let root: HTMLElement;

	setup(() => {
		root = append(mainWindow.document.body, $('div'));
	});

	teardown(() => {
		root.remove();
	});

	/** A 40px by 20px item at the end of `container`. */
	function item(container: HTMLElement): HTMLElement {
		const element = append(container, $('div'));
		element.style.width = '40px';
		element.style.height = '20px';
		element.style.flex = 'none';
		return element;
	}

	/** A strip of three items, 10px apart, inside `root`. */
	function strip(): { container: HTMLElement; items: HTMLElement[] } {
		const container = append(root, $('div'));
		container.style.position = 'relative';
		container.style.display = 'flex';
		container.style.gap = '10px';
		return { container, items: [item(container), item(container), item(container)] };
	}

	function placed(indicator: SlidingIndicator): { transform: string; width: string; height: string; hidden: boolean; first: boolean } {
		const style = indicator.element.style;
		return { transform: style.transform, width: style.width, height: style.height, hidden: indicator.element.hidden === true, first: indicator.element.parentElement?.firstElementChild === indicator.element };
	}

	test('the indicator sits under the item it is moved to, and leaves when there is none', () => {
		const { container, items } = strip();
		const indicator = store.add(new SlidingIndicator(container, 'test-indicator'));
		assert.strictEqual(indicator.element.hidden, true);

		indicator.moveTo(items[2]);
		assert.deepStrictEqual(placed(indicator), { transform: 'translate(100px, 0px)', width: '40px', height: '20px', hidden: false, first: true });

		indicator.moveTo(undefined);
		assert.strictEqual(indicator.element.hidden, true);
	});

	test('it slides only where motion is on', () => {
		const { container, items } = strip();
		const indicator = store.add(new SlidingIndicator(container, 'test-indicator'));

		indicator.moveTo(items[0]);
		indicator.moveTo(items[1]);
		assert.strictEqual(indicator.element.getAnimations().length, 0, 'without monaco-enable-motion');

		root.classList.add('monaco-enable-motion');
		indicator.moveTo(items[2]);
		assert.strictEqual(indicator.element.getAnimations().length, 1, 'with monaco-enable-motion');
	});

	test('with motion on it slides from where it was, even when the strip redrew its items', () => {
		root.classList.add('monaco-enable-motion');
		const { container, items } = strip();
		const indicator = store.add(new SlidingIndicator(container, 'test-indicator'));
		indicator.moveTo(items[0]);
		assert.strictEqual(indicator.element.getAnimations().length, 0, 'appearing does not slide');

		// The strip throws its items away and draws them again, as the model library's tabs do.
		for (const old of items) {
			old.remove();
		}
		const redrawn = [item(container), item(container), item(container)];

		indicator.moveTo(redrawn[1]);
		const animations = indicator.element.getAnimations();
		assert.strictEqual(animations.length, 1);
		const keyframes = (animations[0].effect as KeyframeEffect).getKeyframes();
		assert.deepStrictEqual(keyframes.map(frame => frame.transform), ['translate(0px, 0px)', 'translate(50px, 0px)']);
		assert.strictEqual(indicator.element.style.transform, 'translate(50px, 0px)', 'the final place is already set');
	});

	test('an item in a scrolled strip inside the container is measured where it is seen', () => {
		const container = append(root, $('div'));
		container.style.position = 'relative';
		const scroller = append(container, $('div'));
		scroller.style.display = 'flex';
		scroller.style.width = '100px';
		scroller.style.overflow = 'hidden';
		const inside = [item(scroller), item(scroller), item(scroller), item(scroller)];
		scroller.scrollLeft = 50;
		const indicator = store.add(new SlidingIndicator(container, 'test-indicator'));

		indicator.moveTo(inside[2]);
		assert.strictEqual(indicator.element.style.transform, 'translate(30px, 0px)');
	});

	test('layout moves the indicator without sliding', () => {
		root.classList.add('monaco-enable-motion');
		const { container, items } = strip();
		const indicator = store.add(new SlidingIndicator(container, 'test-indicator'));
		indicator.moveTo(items[0]);
		items[0].style.width = '60px';
		indicator.layout(items[0]);
		assert.deepStrictEqual({ width: indicator.element.style.width, animations: indicator.element.getAnimations().length }, { width: '60px', animations: 0 });
	});

	test('a layout straight after a move does not cut the slide short', () => {
		root.classList.add('monaco-enable-motion');
		const { container, items } = strip();
		const indicator = store.add(new SlidingIndicator(container, 'test-indicator'));
		indicator.moveTo(items[0]);
		indicator.moveTo(items[2]);
		const sliding = indicator.element.getAnimations()[0];
		indicator.layout(items[2]);
		assert.deepStrictEqual({ stillSliding: indicator.element.getAnimations()[0] === sliding, playState: sliding.playState }, { stillSliding: true, playState: 'running' });
	});

	test('disposing takes the indicator out of the strip', () => {
		const { container } = strip();
		const indicator = new SlidingIndicator(container, 'test-indicator');
		indicator.dispose();
		assert.strictEqual(container.querySelector('.nexus-motion-indicator'), null);
	});

	test('a mark handed from one item to the next slides from where the last one was', () => {
		root.classList.add('monaco-enable-motion');
		const { container, items } = strip();
		const marks = items.map(item => {
			item.style.position = 'relative';
			const mark = append(item, $('div'));
			mark.style.position = 'absolute';
			mark.style.inset = '0';
			return mark;
		});

		markLeaving(container, marks[0]);
		const slid = markArriving(container, marks[2]);
		const frames = (slid?.effect as KeyframeEffect | undefined)?.getKeyframes().map(frame => frame.transform);
		slid?.cancel();

		// Nothing was handed over this time: the mark simply appears.
		const appeared = markArriving(container, marks[1]);

		assert.deepStrictEqual({ frames, appeared }, { frames: ['translate(-100px, 0px)', 'translate(0px, 0px)'], appeared: undefined });
	});

	// High contrast hides the activity bar's mark while its item is focused, which clicking it does:
	// the mark it left had no size, and a slide from it began in the window's corner.
	test('a mark that left with no size is not slid from', () => {
		root.classList.add('monaco-enable-motion');
		const { container, items } = strip();
		const hiddenMark = append(items[0], $('div'));
		const mark = append(items[2], $('div'));
		mark.style.width = '10px';
		mark.style.height = '10px';

		markLeaving(container, hiddenMark);
		assert.strictEqual(markArriving(container, mark), undefined);
	});

	// The radio control is built before its owner attaches it, and its buttons are styled by whoever
	// builds on it: the pill waits to be in the document, and wears the active button's colours.
	test('the radio control\'s pill appears once the control is attached, and follows the active option', async () => {
		const radio = store.add(new Radio({ items: [{ text: 'One', isActive: true }, { text: 'Two' }, { text: 'Three' }] }));
		const pill = radio.domNode.firstElementChild as HTMLElement;
		const hiddenWhileDetached = pill.hidden;
		append(root, radio.domNode);
		await new Promise(resolve => mainWindow.requestAnimationFrame(() => mainWindow.requestAnimationFrame(resolve)));

		const buttons = [...radio.domNode.children].filter(child => child !== pill) as HTMLElement[];
		const drawnUnder = (button: HTMLElement) => pill.style.transform === `translate(${button.offsetLeft}px, ${button.offsetTop}px)` && pill.style.width === `${button.offsetWidth}px`;
		const underFirst = drawnUnder(buttons[0]);
		radio.setActiveItem(2);

		assert.deepStrictEqual({
			hiddenWhileDetached,
			shownOnceAttached: pill.hidden === false,
			underFirst,
			underThird: drawnUnder(buttons[2]),
			claimsTheGround: radio.domNode.classList.contains('nexus-motion-indicated'),
			wearsColours: pill.style.backgroundColor !== '',
		}, { hiddenWhileDetached: true, shownOnceAttached: true, underFirst: true, underThird: true, claimsTheGround: true, wearsColours: true });
	});

	test('springAnimate does nothing where motion is off', () => {
		const element = append(root, $('div'));
		assert.strictEqual(springAnimate(element, [{ opacity: 0 }, { opacity: 1 }], nexusSprings.press), undefined);
		root.classList.add('monaco-enable-motion');
		const animation = springAnimate(element, [{ opacity: 0 }, { opacity: 1 }], nexusSprings.press);
		assert.ok(animation);
		assert.strictEqual(animation.effect?.getTiming().duration, 500);
		animation.cancel();
	});

	test('removeWithExit takes the element away at once and leaves no copy where motion is off', () => {
		const element = append(root, $('div.window#window'));
		removeWithExit(element, copy => [copy.animate([{ opacity: 1 }, { opacity: 0 }], 100)]);
		assert.deepStrictEqual({ attached: element.isConnected, children: root.children.length }, { attached: false, children: 0 });
	});

	test('with motion on, a copy nobody can reach plays the exit and then goes', async () => {
		root.classList.add('monaco-enable-motion');
		const element = append(root, $('div.window#window'));
		const input = append(element, $<HTMLInputElement>('input#search'));
		input.value = 'typed';
		const key = append(element, $<HTMLInputElement>('input'));
		key.type = 'password';
		key.value = 'sk-secret';
		const after = append(root, $('div.after'));

		let finish: () => void = () => { };
		removeWithExit(element, copy => {
			const animation = copy.animate([{ opacity: 1 }, { opacity: 0 }], 10_000);
			finish = () => animation.finish();
			return [animation];
		});

		assert.strictEqual(element.isConnected, false);
		const copy = root.firstElementChild as HTMLElement;
		assert.deepStrictEqual({
			classes: [...copy.classList],
			inert: copy.inert,
			hidden: copy.getAttribute('aria-hidden'),
			ids: root.querySelectorAll('[id]').length,
			typed: (copy.children[0] as HTMLInputElement).value,
			key: (copy.children[1] as HTMLInputElement).value,
			before: copy.nextElementSibling === after,
		}, {
			classes: ['window', 'nexus-motion-exiting'],
			inert: true,
			hidden: 'true',
			ids: 0,
			typed: 'typed',
			key: '',
			before: true,
		});

		finish();
		await new Promise(resolve => setTimeout(resolve, 0));
		assert.strictEqual(copy.isConnected, false);
	});

	test('a tooltip leaves to half its size on its spring, and a popover arrives from 0.95, only where motion is on', () => {
		const element = append(root, $('div'));
		const still = { tooltip: tooltipExit(element), popover: popoverEnter(element) };
		root.classList.add('monaco-enable-motion');
		const tooltip = tooltipExit(element)!;
		const popover = popoverEnter(element, 'bottom right')!;
		const frames = (animation: Animation) => (animation.effect as KeyframeEffect).getKeyframes().map(one => ({ opacity: one.opacity, scale: one.scale, origin: one.transformOrigin }));

		assert.deepStrictEqual({
			still,
			tooltip: { frames: frames(tooltip), duration: tooltip.effect?.getTiming().duration, fill: tooltip.effect?.getTiming().fill },
			popover: { frames: frames(popover), duration: popover.effect?.getTiming().duration },
		}, {
			still: { tooltip: undefined, popover: undefined },
			tooltip: {
				frames: [{ opacity: '1', scale: '1', origin: undefined }, { opacity: '0', scale: '0.5', origin: undefined }],
				duration: 500,
				fill: 'forwards',
			},
			popover: {
				frames: [{ opacity: '0', scale: '0.95', origin: 'right bottom' }, { opacity: '1', scale: '1', origin: 'right bottom' }],
				duration: 200,
			},
		});
		tooltip.cancel();
		popover.cancel();
	});

	test('a section\'s content rises 20px into place as it opens and sinks as it closes, over 350ms, only where motion is on', () => {
		const element = append(root, $('div'));
		const still = accordionEnter(element);
		root.classList.add('monaco-enable-motion');
		const enter = accordionEnter(element)!;
		const exit = accordionExit(element);
		const frames = (animation: Animation) => (animation.effect as KeyframeEffect).getKeyframes().map(one => ({ opacity: one.opacity, translate: one.translate }));

		assert.deepStrictEqual({
			still,
			enter: { frames: frames(enter), duration: enter.effect?.getTiming().duration },
			exit: { frames: frames(exit), duration: exit.effect?.getTiming().duration, fill: exit.effect?.getTiming().fill },
		}, {
			still: undefined,
			enter: { frames: [{ opacity: '0', translate: '0px 20px' }, { opacity: '1', translate: '0px' }], duration: 350 },
			exit: { frames: [{ opacity: '1', translate: '0px' }, { opacity: '0', translate: '0px 20px' }], duration: 350, fill: 'forwards' },
		});
		enter.cancel();
		exit.cancel();
	});

	test('a dialog leaves on a copy, and its box is found where the dialog keeps it, in the copy too', async () => {
		root.classList.add('monaco-enable-motion');
		const ground = append(root, $('div.ground'));
		const box = append(append(ground, $('div.shadow')), $('div.box'));
		box.textContent = 'Save changes?';

		removeWithDialogExit(ground, one => one.firstElementChild?.firstElementChild ?? null);

		const copy = root.firstElementChild as HTMLElement;
		const copyBox = copy.firstElementChild?.firstElementChild as HTMLElement;
		const moving = (element: HTMLElement) => element.getAnimations().length;
		const seen = {
			goneAtOnce: !ground.isConnected,
			copy: [...copy.classList],
			groundClears: moving(copy),
			boxLeaves: moving(copyBox),
			stillSays: copyBox.textContent,
		};
		for (const animation of [...copy.getAnimations(), ...copyBox.getAnimations()]) {
			animation.finish();
		}
		await new Promise(resolve => setTimeout(resolve, 0));

		assert.deepStrictEqual({ ...seen, copyGone: !copy.isConnected }, {
			goneAtOnce: true,
			copy: ['ground', 'nexus-motion-exiting'],
			groundClears: 1,
			boxLeaves: 1,
			stillSays: 'Save changes?',
			copyGone: true,
		});
	});

	test('a lifted copy is laid over the workbench where it was seen, in a bare copy of its host, so a host that hides cannot take it along', async () => {
		root.classList.add('monaco-enable-motion');
		const host = append(root, $('div.stack.visible#stack'));
		host.style.position = 'absolute';
		host.style.left = '30px';
		host.style.top = '40px';
		const toast = append(host, $('div.toast'));
		toast.style.height = '20px';
		toast.style.width = '50px';
		toast.style.marginTop = '5px';
		toast.textContent = 'Saved';
		const where = toast.getBoundingClientRect();

		removeWithExit(toast, copy => [copy.animate([{ opacity: 1 }, { opacity: 0 }], 10_000)], { lift: true });
		host.classList.remove('visible');
		host.style.display = 'none';

		const lifted = root.lastElementChild as HTMLElement;
		const copy = lifted.firstElementChild as HTMLElement;
		const box = (element: HTMLElement) => { const r = element.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); };
		const seen = {
			toastGone: !toast.isConnected,
			hostKeptItsClasses: [...lifted.classList],
			hostHasNoId: !lifted.id,
			copy: copy.textContent,
			copyAt: box(copy),
		};
		for (const animation of copy.getAnimations()) {
			animation.finish();
		}
		await new Promise(resolve => setTimeout(resolve, 0));

		assert.deepStrictEqual({ ...seen, liftedGone: !lifted.isConnected }, {
			toastGone: true,
			hostKeptItsClasses: ['stack', 'visible', 'nexus-motion-exiting'],
			hostHasNoId: true,
			copy: 'Saved',
			copyAt: [where.left, where.top, where.width, where.height].map(Math.round),
			liftedGone: true,
		});
	});

	test('removeWithExit is safe on an element that is not attached', () => {
		const element = $('div');
		removeWithExit(element, () => []);
		assert.strictEqual(element.isConnected, false);
	});
});
