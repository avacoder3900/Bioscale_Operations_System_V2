// Cricut Directions for Cutting (heat shield strips, 7 per mat).
// Text is the author's wording, kept verbatim; pictures come from the same document.
import p1_1 from '$lib/assets/heat-shield/p1-1.png';
import p1_2 from '$lib/assets/heat-shield/p1-2.png';
import p2_1 from '$lib/assets/heat-shield/p2-1.png';
import p2_2 from '$lib/assets/heat-shield/p2-2.png';
import p3_1 from '$lib/assets/heat-shield/p3-1.png';
import p3_2 from '$lib/assets/heat-shield/p3-2.png';
import p4_1 from '$lib/assets/heat-shield/p4-1.png';
import p4_2 from '$lib/assets/heat-shield/p4-2.png';
import p5_1 from '$lib/assets/heat-shield/p5-1.png';
import p5_2 from '$lib/assets/heat-shield/p5-2.png';
import p6_1 from '$lib/assets/heat-shield/p6-1.png';
import p6_2 from '$lib/assets/heat-shield/p6-2.png';
import p6_3 from '$lib/assets/heat-shield/p6-3.png';
import p6_4 from '$lib/assets/heat-shield/p6-4.png';
import p7_1 from '$lib/assets/heat-shield/p7-1.png';
import p8_1 from '$lib/assets/heat-shield/p8-1.png';

export type CricutImage = { src: string; caption?: string };
export type CricutStep = { text: string[]; link?: { href: string; label: string }; images: CricutImage[] };

export const CRICUT_DIRECTIONS_TITLE = 'Cricut Directions For Cutting';

export const CRICUT_DIRECTIONS: CricutStep[] = [
	{ text: ['Install Cricut Design Space app, search for the Explore 5:'], link: { href: 'https://design.cricut.com/', label: 'https://design.cricut.com/' }, images: [] },
	{ text: ['Open a new project by pressing the button in the top right.'], images: [{ src: p1_1 }] },
	{ text: ['Open a Blank Canvas, near the bottom of the list.'], images: [{ src: p1_2 }] },
	{ text: ['Press Upload and drag the SVG file into the box.', 'Please use the SVG, as DXF conversion is poorly implemented into Cricut.'], images: [{ src: p2_1 }] },
	{ text: ['Click on the design and press the Attach paperclip button, or press Alt + A.'], images: [{ src: p2_2 }] },
	{ text: ['Copy and paste the design until you have seven total.'], images: [{ src: p3_1 }] },
	{ text: ['Press the green “Make” button at the top rate.'], images: [{ src: p3_2 }] },
	{
		text: [
			'Align the top line corner, specifically of the thick rectangle outline, use the up and down arrow keys to align the horizontal and vertical lines.',
			'After this, press left seven (7) times.',
			'Press down seven (7) times.'
		],
		images: [
			{ src: p4_1, caption: 'Correct Alignment Before Adjustment' },
			{ src: p4_2, caption: 'Alignment After Adjustment' }
		]
	},
	{ text: ['Make sure you are connected to the Cricut Explore 5 either through Bluetooth or through the USB-C cable.'], images: [] },
	{ text: ['Click on the green text, “Browse All Materials” underneath the Bookmarked materials.'], images: [{ src: p5_1 }] },
	{ text: ['Click the green text at the bottom labeled “Material Settings”'], images: [{ src: p5_2 }] },
	{ text: ['Scroll all the way down, then select Add New Material, name it something recognizable.'], images: [{ src: p6_1 }, { src: p6_2 }] },
	{
		text: ['Change from Fine-Point Blade to Deep-Point Blade, the default pressure has served me well. Set Multi-cut to 2x. I recommend adding the pressure setting value and multi-cut setting value to the name as well.'],
		images: [{ src: p6_3 }]
	},
	{ text: ['Save your material and bookmark it for easy access. It’s easier to search for it by name.'], images: [{ src: p6_4 }] },
	{
		text: ['Select your material, keep pressure at Default. 175 has been enough to cut through any additional tape, but a dull blade may need more pressure, or need replacing.'],
		images: []
	},
	{ text: ['Make sure mat is the correct, rectangular 12-inch by 24-inch mat.'], images: [{ src: p7_1 }] },
	{
		text: ['Decide if you need to mirror the design. If you are using the Aluminum Side Down file, make sure the aluminum side is down on the mat, if the file name says so.'],
		images: []
	},
	{ text: ['Cut 8-inch strips of the aluminum tape.'], images: [] },
	{
		text: ['Place them aluminum side down onto the mat, aligned horizontally with the 1-inch marking. We offset the digital positions earlier because our mat has an offset, so make sure to follow the physical lines. There should be about half an inch of extra material to the left and right.'],
		images: [{ src: p8_1 }]
	},
	{
		text: ['Use tape to secure the Aluminum onto the mat. I use a roller to flatten first, then strips of tape horizontally to cover the top and bottom. 2-inch packing tape is strongly recommended, but not always necessary. I have had many successful runs with Scotch tape along the top and bottom of each strip.'],
		images: []
	},
	{ text: ['Load the mat into the Cricut, against the rubber gray gears, then press Go on the Cricut.'], images: [] }
];
