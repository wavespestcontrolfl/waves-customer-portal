import { COLORS as B, CUSTOMER_SECTION_LABEL, FONTS } from '../../theme-brand';
import Icon from '../Icon';

export const VISIT_PREP_HEADING = 'Before & after your visit';

export const VISIT_PREP_COPY = {
  pest: {
    default: [
      'Unlock side gates and clear walkways around the exterior foundation before arrival.',
      'Keep everyone off treated areas until sprays have dried per the product label.',
      'Need interior service? Let us know before the visit or tell your technician on arrival.',
    ],
    commercial: [
      'Provide access to exterior perimeter areas, utility rooms, and any scheduled interior spaces.',
      'Keep staff and guests off treated areas until sprays have dried per the product label.',
      'Share any new activity locations with your technician on arrival at the facility.',
    ],
  },
  lawn: {
    default: [
      'Unlock yard gates and clear toys, bowls, or hoses from the turf before arrival.',
      'Keep everyone off treated grass until sprays have dried per the product label.',
      'Follow your service report after the visit for product-specific mowing and watering timing.',
    ],
    commercial: [
      'Unlock turf access gates and clear cones, hoses, or equipment from landscaped grounds.',
      'Keep staff and guests off treated turf until sprays have dried per the product label.',
      'Follow your service report after the visit for product-specific mowing and irrigation timing.',
    ],
  },
  mosquito: {
    default: [
      'Unlock gates and clear patio or yard areas around shrubs and fence lines.',
      'Keep everyone off treated foliage and yard areas until sprays have dried.',
      'Empty standing water in buckets, saucers, and toys weekly to reduce breeding spots.',
    ],
    commercial: [
      'Provide access to perimeter foliage, shaded walkways, and outdoor seating grounds.',
      'Keep staff and guests off treated foliage and grounds until sprays have dried.',
      'Empty standing water in outdoor drains, trays, or containers to reduce breeding sites.',
    ],
  },
  tree_shrub: {
    default: [
      'Unlock gates so your technician can reach landscape beds, shrubs, and trees.',
      'Keep everyone off treated shrubs and beds until sprays have dried per label directions.',
      'Water beds normally unless your service report notes a short wait.',
    ],
    commercial: [
      'Provide access to landscaped beds, ornamental shrubs, and trees across the facility.',
      'Keep staff and guests off treated shrubs and beds until sprays have dried per label directions.',
      'Run landscape irrigation normally unless your service report notes a short wait.',
    ],
  },
  termite: {
    default: [
      'Keep perimeter gates unlocked and clear mulch or items away from station lids.',
      'Leave bait stations undisturbed between visits so monitoring stays accurate.',
      'If you spot winged insects near windows, take a photo and message us in the app.',
    ],
    commercial: [
      'Keep perimeter access open and keep mulch or storage clear of bait station lids.',
      'Leave monitoring stations undisturbed between visits so facility checks stay accurate.',
      'If staff spot winged insects near windows or doors, share a photo with our office.',
    ],
  },
  rodent: {
    default: [
      'Unlock perimeter gates and keep exterior bait stations clear of debris or storage.',
      'Leave stations closed and in place between visits; technicians inspect and rotate bait.',
      'Trim tree limbs back from rooflines and keep outdoor trash lids closed.',
    ],
    commercial: [
      'Provide access to exterior walls, loading zones, and perimeter bait stations.',
      'Leave stations closed and anchored between visits; technicians inspect and service each unit.',
      'Keep dumpster lids closed and exterior doors sealed to limit entry points.',
    ],
  },
  general: {
    default: [
      'Unlock gates and provide access to the areas scheduled for service.',
      'Keep everyone off treated areas until applications have dried per the product label.',
      'Check your service report after the visit for product details and follow-up notes.',
    ],
    commercial: [
      'Provide facility access to the interior and exterior areas scheduled for service.',
      'Keep staff and guests off treated areas until applications have dried per the product label.',
      'Check your service report after the visit for product details and facility follow-up notes.',
    ],
  },
};

const FAMILY_FROM_SERVICE_FAMILY = {
  termite: 'termite',
  termite_bait: 'termite',
  rodent: 'rodent',
  rodent_bait: 'rodent',
  mosquito: 'mosquito',
  tree_shrub: 'tree_shrub',
  lawn_care: 'lawn',
  pest_control: 'pest',
};

const FAMILY_MATCHERS = [
  ['termite', /\b(termite|wdo|sentricon|trelona|pre[- ]?slab|bora[- ]?care)\b/],
  ['rodent', /\b(rodent|rat|mice|mouse|wildlife|exclusion|trapping)\b/],
  ['mosquito', /\b(mosquito|larvicide)\b/],
  ['tree_shrub', /\b(tree|shrub|ornamental|palm)\b/],
  ['lawn', /\b(lawn|turf|fertiliz|weed|fungicide|chinch)\b/],
  ['pest', /\b(pest|ant|roach|spider|bug|wasp|flea|tick|bed\s*bug)\b/],
];

export function visitPrepFamily(serviceType, serviceFamily = null) {
  const famKey = String(serviceFamily || '').trim().toLowerCase();
  if (famKey && FAMILY_FROM_SERVICE_FAMILY[famKey]) {
    return FAMILY_FROM_SERVICE_FAMILY[famKey];
  }
  const text = String(serviceType || '').toLowerCase();
  for (const [key, pattern] of FAMILY_MATCHERS) {
    if (pattern.test(text)) return key;
  }
  return 'general';
}

export function visitPrepItems({ serviceType, serviceFamily = null, isCommercial = false } = {}) {
  const family = visitPrepFamily(serviceType, serviceFamily);
  const group = VISIT_PREP_COPY[family] || VISIT_PREP_COPY.general;
  return isCommercial ? group.commercial : group.default;
}

export default function VisitPrepGuidance({ visit, subtle = '#FAF8F3' }) {
  const items = visitPrepItems({
    serviceType: visit?.serviceType,
    serviceFamily: visit?.serviceFamily,
    isCommercial: visit?.isCommercial === true,
  });

  return (
    <div style={{
      marginTop: 12,
      padding: 12,
      borderRadius: 10,
      background: subtle,
      border: '1px solid #E7E2D7',
      fontFamily: FONTS.body,
    }}>
      <div data-glass="chip" style={{ ...CUSTOMER_SECTION_LABEL, marginBottom: 8 }}>
        <Icon name="clipboard" size={14} strokeWidth={2} />
        {VISIT_PREP_HEADING}
      </div>
      <div style={{ display: 'grid', gap: 6 }}>
        {items.map((item) => (
          <div key={item} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 14, color: B.grayDark, lineHeight: 1.45 }}>
            <Icon name="check" size={14} strokeWidth={2} style={{ color: B.glassNavy, marginTop: 3, flexShrink: 0 }} />
            <span>{item}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
