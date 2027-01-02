import type { ConstructionMode } from './construction';
import type { PatchContinuity, PatternObjectType, SlotReliefShape, TabCornerShape } from './modelProtocol';
import type { BoreType, CoilSection, GearType } from './primitives';
import type { ReliefShape, SheetCorner } from './sheetRule';
import type { AxisPickSource } from './viewport';
import box from './assets/icons/box.svg?raw';
import cylinder from './assets/icons/cylinder.svg?raw';
import cone from './assets/icons/cone.svg?raw';
import sphere from './assets/icons/sphere.svg?raw';
import torus from './assets/icons/torus.svg?raw';
import coil from './assets/icons/coil.svg?raw';
import coilCircular from './assets/icons/coil-circular.svg?raw';
import coilSquare from './assets/icons/coil-square.svg?raw';
import coilTriangularExternal from './assets/icons/coil-triangular-external.svg?raw';
import coilTriangularInternal from './assets/icons/coil-triangular-internal.svg?raw';
import gear from './assets/icons/gear.svg?raw';
import gearSpur from './assets/icons/gear-spur.svg?raw';
import gearHelical from './assets/icons/gear-helical.svg?raw';
import gearHerringbone from './assets/icons/gear-herringbone.svg?raw';
import gearInternal from './assets/icons/gear-internal.svg?raw';
import gearRack from './assets/icons/gear-rack.svg?raw';
import gearBevel from './assets/icons/gear-bevel.svg?raw';
import gearWorm from './assets/icons/gear-worm.svg?raw';
import gearWormWheel from './assets/icons/gear-worm-wheel.svg?raw';
import gearPulley from './assets/icons/gear-pulley.svg?raw';
import gearBelt from './assets/icons/gear-belt.svg?raw';
import boreRound from './assets/icons/bore-round.svg?raw';
import boreKeyway from './assets/icons/bore-keyway.svg?raw';
import boreDFlat from './assets/icons/bore-d-flat.svg?raw';
import pipe from './assets/icons/pipe.svg?raw';
import pipeSolid from './assets/icons/pipe-solid.svg?raw';
import pipeHollow from './assets/icons/pipe-hollow.svg?raw';
import ambientOcclusion from './assets/icons/ambient-occlusion.svg?raw';
import axis from './assets/icons/axis.svg?raw';
import surfaceAxis from './assets/icons/axis-surface.svg?raw';
import perpendicularFace from './assets/icons/axis-perpendicular.svg?raw';
import twoPlanes from './assets/icons/axis-through-planes.svg?raw';
import twoPoints from './assets/icons/axis-through-points.svg?raw';
import edgeAxis from './assets/icons/axis-edge.svg?raw';
import body from './assets/icons/body.svg?raw';
import assembly from './assets/icons/assembly.svg?raw';
import camAdaptive from './assets/icons/cam-adaptive.svg?raw';
import camBore from './assets/icons/cam-bore.svg?raw';
import camChamfer from './assets/icons/cam-chamfer.svg?raw';
import camContour from './assets/icons/cam-contour.svg?raw';
import camDrill from './assets/icons/cam-drill.svg?raw';
import camFace from './assets/icons/cam-face.svg?raw';
import camMachine from './assets/icons/cam-machine.svg?raw';
import camNextOperation from './assets/icons/cam-next-operation.svg?raw';
import camParallel from './assets/icons/cam-parallel.svg?raw';
import camPocket from './assets/icons/cam-pocket.svg?raw';
import camPost from './assets/icons/cam-post.svg?raw';
import camPreviousOperation from './assets/icons/cam-previous-operation.svg?raw';
import camProgram from './assets/icons/cam-program.svg?raw';
import camRough from './assets/icons/cam-rough.svg?raw';
import camSetup from './assets/icons/cam-setup.svg?raw';
import camSimulate from './assets/icons/cam-simulate.svg?raw';
import camTool from './assets/icons/cam-tool.svg?raw';
import camWaterline from './assets/icons/cam-waterline.svg?raw';
import camToolLibrary from './assets/icons/cam-tool-library.svg?raw';
import check from './assets/icons/check.svg?raw';
import chevronDown from './assets/icons/chevron-down.svg?raw';
import duplicate from './assets/icons/duplicate.svg?raw';
import ground from './assets/icons/ground.svg?raw';
import insertFile from './assets/icons/insert-file.svg?raw';
import insertPart from './assets/icons/insert-part.svg?raw';
import joint from './assets/icons/joint.svg?raw';
import jointRigid from './assets/icons/joint-rigid.svg?raw';
import jointRevolute from './assets/icons/joint-revolute.svg?raw';
import jointSlider from './assets/icons/joint-slider.svg?raw';
import jointCylindrical from './assets/icons/joint-cylindrical.svg?raw';
import jointPinSlot from './assets/icons/joint-pin-slot.svg?raw';
import jointPlanar from './assets/icons/joint-planar.svg?raw';
import jointBall from './assets/icons/joint-ball.svg?raw';
import asBuiltJoint from './assets/icons/as-built-joint.svg?raw';
import rigidGroup from './assets/icons/rigid-group.svg?raw';
import folder from './assets/icons/folder.svg?raw';
import motionLink from './assets/icons/motion-link.svg?raw';
import interference from './assets/icons/interference.svg?raw';
import explode from './assets/icons/explode.svg?raw';
import autoExplode from './assets/icons/auto-explode.svg?raw';
import bom from './assets/icons/bom.svg?raw';
import chamfer from './assets/icons/chamfer.svg?raw';
import chamferEqual from './assets/icons/chamfer-equal.svg?raw';
import chamferTwoDistances from './assets/icons/chamfer-two-distances.svg?raw';
import chamferAngle from './assets/icons/chamfer-angle.svg?raw';
import chamferMiter from './assets/icons/chamfer-miter.svg?raw';
import chamferFacet from './assets/icons/chamfer-facet.svg?raw';
import chamferBlend from './assets/icons/chamfer-blend.svg?raw';
import chamferSmoothBlend from './assets/icons/chamfer-smooth-blend.svg?raw';
import circularPattern from './assets/icons/circular-pattern.svg?raw';
import circularPatternFull from './assets/icons/circular-pattern-full.svg?raw';
import circularPatternPartial from './assets/icons/circular-pattern-partial.svg?raw';
import circularPatternSymmetric from './assets/icons/circular-pattern-symmetric.svg?raw';
import combine from './assets/icons/combine.svg?raw';
import eyeOff from './assets/icons/eye-off.svg?raw';
import eye from './assets/icons/eye.svg?raw';
import extrude from './assets/icons/extrude.svg?raw';
import extrudeOne from './assets/icons/extrude-one.svg?raw';
import extrudeTwo from './assets/icons/extrude-two.svg?raw';
import extrudeSymmetric from './assets/icons/extrude-symmetric.svg?raw';
import fillet from './assets/icons/fillet.svg?raw';
import filletConstant from './assets/icons/fillet-constant.svg?raw';
import filletChord from './assets/icons/fillet-chord.svg?raw';
import filletVariable from './assets/icons/fillet-variable.svg?raw';
import filletAsymmetric from './assets/icons/fillet-asymmetric.svg?raw';
import filletRollingBall from './assets/icons/fillet-rolling-ball.svg?raw';
import filletSetback from './assets/icons/fillet-setback.svg?raw';
import hole from './assets/icons/hole.svg?raw';
import holeSimple from './assets/icons/hole-simple.svg?raw';
import holeCounterbore from './assets/icons/hole-counterbore.svg?raw';
import holeCountersink from './assets/icons/hole-countersink.svg?raw';
import holeSingle from './assets/icons/hole-single.svg?raw';
import holeMultiple from './assets/icons/hole-multiple.svg?raw';
import holePlain from './assets/icons/hole-plain.svg?raw';
import holeClearance from './assets/icons/hole-clearance.svg?raw';
import holeTapped from './assets/icons/hole-tapped.svg?raw';
import holeDistance from './assets/icons/hole-distance.svg?raw';
import holeThrough from './assets/icons/hole-through.svg?raw';
import holeFlat from './assets/icons/hole-flat.svg?raw';
import holeAngle from './assets/icons/hole-angle.svg?raw';
import cellGrid from './assets/icons/cell-grid.svg?raw';
import cellCut from './assets/icons/cell-cut.svg?raw';
import cellRaised from './assets/icons/cell-raised.svg?raw';
import cellReverse from './assets/icons/cell-reverse.svg?raw';
import cellWhole from './assets/icons/cell-whole.svg?raw';
import cellFree from './assets/icons/cell-free.svg?raw';
import cellSnap from './assets/icons/cell-snap.svg?raw';
import cellSameClip from './assets/icons/cell-same-clip.svg?raw';
import cellHexagon from './assets/icons/cell-hexagon.svg?raw';
import cellSquare from './assets/icons/cell-square.svg?raw';
import cellCircle from './assets/icons/cell-circle.svg?raw';
import cellTriangle from './assets/icons/cell-triangle.svg?raw';
import cellPolygon from './assets/icons/cell-polygon.svg?raw';
import cellVoronoi from './assets/icons/cell-voronoi.svg?raw';
import emboss from './assets/icons/emboss.svg?raw';
import embossRaised from './assets/icons/emboss-raised.svg?raw';
import embossSunk from './assets/icons/emboss-sunk.svg?raw';
import thread from './assets/icons/thread.svg?raw';
import threadRight from './assets/icons/thread-right.svg?raw';
import threadLeft from './assets/icons/thread-left.svg?raw';
import threadFull from './assets/icons/thread-full.svg?raw';
import threadLength from './assets/icons/thread-length.svg?raw';
import shuffle from './assets/icons/shuffle.svg?raw';
import loft from './assets/icons/loft.svg?raw';
import mirror from './assets/icons/mirror.svg?raw';
import patternFeatures from './assets/icons/pattern-features.svg?raw';
import patternConstruction from './assets/icons/pattern-construction.svg?raw';
import newDocument from './assets/icons/new-document.svg?raw';
import newPart from './assets/icons/new-part.svg?raw';
import newSketch from './assets/icons/new.svg?raw';
import opCut from './assets/icons/op-cut.svg?raw';
import opIntersect from './assets/icons/op-intersect.svg?raw';
import opJoin from './assets/icons/op-join.svg?raw';
import opNewBody from './assets/icons/op-new-body.svg?raw';
import pathPattern from './assets/icons/path-pattern.svg?raw';
import pathPatternDistance from './assets/icons/path-pattern-distance.svg?raw';
import pathPatternFraction from './assets/icons/path-pattern-fraction.svg?raw';
import pathPatternOneDirection from './assets/icons/path-pattern-one-direction.svg?raw';
import pathPatternSymmetric from './assets/icons/path-pattern-symmetric.svg?raw';
import pathPatternIdentical from './assets/icons/path-pattern-identical.svg?raw';
import pathPatternDirection from './assets/icons/path-pattern-direction.svg?raw';
import pause from './assets/icons/pause.svg?raw';
import plane from './assets/icons/plane.svg?raw';
import offsetPlane from './assets/icons/plane-offset.svg?raw';
import angledPlane from './assets/icons/plane-angle.svg?raw';
import midplane from './assets/icons/plane-mid.svg?raw';
import planeThroughEdges from './assets/icons/plane-through-edges.svg?raw';
import planeThroughPoints from './assets/icons/plane-through-points.svg?raw';
import tangentPlane from './assets/icons/plane-tangent.svg?raw';
import perpendicularPlane from './assets/icons/plane-perpendicular.svg?raw';
import planeAlongPath from './assets/icons/plane-along-path.svg?raw';
import point from './assets/icons/point.svg?raw';
import splineFit from './assets/icons/spline-fit.svg?raw';
import splineEdit from './assets/icons/spline-edit.svg?raw';
import splineAdd from './assets/icons/spline-add.svg?raw';
import splineAuto from './assets/icons/spline-auto.svg?raw';
import splineBound from './assets/icons/spline-bound.svg?raw';
import splineFree from './assets/icons/spline-free.svg?raw';
import splineNormal from './assets/icons/spline-normal.svg?raw';
import splineTangent from './assets/icons/spline-tangent.svg?raw';
import splineForward from './assets/icons/spline-forward.svg?raw';
import splineReverse from './assets/icons/spline-reverse.svg?raw';
import splineOpen from './assets/icons/spline-open.svg?raw';
import splineClosed from './assets/icons/spline-closed.svg?raw';
import spacePoint from './assets/icons/point-space.svg?raw';
import vertexPoint from './assets/icons/point-vertex.svg?raw';
import projectionOrtho from './assets/icons/projection-ortho.svg?raw';
import projectionPerspective from './assets/icons/projection-perspective.svg?raw';
import pull from './assets/icons/pull.svg?raw';
import rectangularPattern from './assets/icons/rectangular-pattern.svg?raw';
import patternOneDirection from './assets/icons/pattern-one-direction.svg?raw';
import patternSymmetric from './assets/icons/pattern-symmetric.svg?raw';
import removeFeature from './assets/icons/remove-feature.svg?raw';
import edit from './assets/icons/rename.svg?raw';
import rename from './assets/icons/text-rename.svg?raw';
import resume from './assets/icons/resume.svg?raw';
import revolve from './assets/icons/revolve.svg?raw';
import revolvePartial from './assets/icons/revolve-partial.svg?raw';
import revolveFull from './assets/icons/revolve-full.svg?raw';
import revolveOne from './assets/icons/revolve-one.svg?raw';
import revolveTwo from './assets/icons/revolve-two.svg?raw';
import revolveSymmetric from './assets/icons/revolve-symmetric.svg?raw';
import pickAny from './assets/icons/pick-any.svg?raw';
import pickSketchLine from './assets/icons/pick-sketch-line.svg?raw';
import pickBodyEdge from './assets/icons/pick-body-edge.svg?raw';
import pickOriginAxis from './assets/icons/pick-origin-axis.svg?raw';
import save from './assets/icons/save.svg?raw';
import saveAs from './assets/icons/save-as.svg?raw';
import draft from './assets/icons/draft.svg?raw';
import move from './assets/icons/move.svg?raw';
import moveFaces from './assets/icons/move-faces.svg?raw';
import moveTranslate from './assets/icons/move-translate.svg?raw';
import moveRotate from './assets/icons/move-rotate.svg?raw';
import movePointToPoint from './assets/icons/move-point-to-point.svg?raw';
import movePointToPosition from './assets/icons/move-point-to-position.svg?raw';
import align from './assets/icons/align.svg?raw';
import scale from './assets/icons/scale.svg?raw';
import scaleUniform from './assets/icons/scale-uniform.svg?raw';
import scalePerAxis from './assets/icons/scale-per-axis.svg?raw';
import section from './assets/icons/section.svg?raw';
import measure from './assets/icons/measure.svg?raw';
import shell from './assets/icons/shell.svg?raw';
import shellInside from './assets/icons/shell-inside.svg?raw';
import shellOutside from './assets/icons/shell-outside.svg?raw';
import shellBoth from './assets/icons/shell-both.svg?raw';
import sketch from './assets/icons/sketch.svg?raw';
import splitBody from './assets/icons/split-body.svg?raw';
import surface from './assets/icons/surface.svg?raw';
import baseFlange from './assets/icons/base-flange.svg?raw';
import baseFlangeDefault from './assets/icons/base-flange-default.svg?raw';
import baseFlangeFlipped from './assets/icons/base-flange-flipped.svg?raw';
import contourFlange from './assets/icons/contour-flange.svg?raw';
import contourFlangeOne from './assets/icons/contour-flange-one.svg?raw';
import contourFlangeSymmetric from './assets/icons/contour-flange-symmetric.svg?raw';
import contourFlangeOuter from './assets/icons/contour-flange-outer.svg?raw';
import contourFlangeInner from './assets/icons/contour-flange-inner.svg?raw';
import flange from './assets/icons/flange.svg?raw';
import flangeMeasureOuter from './assets/icons/flange-measure-outer.svg?raw';
import flangeMeasureInner from './assets/icons/flange-measure-inner.svg?raw';
import flangeMeasureWall from './assets/icons/flange-measure-wall.svg?raw';
import flangePositionInside from './assets/icons/flange-position-inside.svg?raw';
import flangePositionOutside from './assets/icons/flange-position-outside.svg?raw';
import flangePositionAdjacent from './assets/icons/flange-position-adjacent.svg?raw';
import hem from './assets/icons/hem.svg?raw';
import hemFlat from './assets/icons/hem-flat.svg?raw';
import hemOpen from './assets/icons/hem-open.svg?raw';
import hemRolled from './assets/icons/hem-rolled.svg?raw';
import hemTeardrop from './assets/icons/hem-teardrop.svg?raw';
import hemRope from './assets/icons/hem-rope.svg?raw';
import hemPositionInside from './assets/icons/hem-position-inside.svg?raw';
import hemPositionOutside from './assets/icons/hem-position-outside.svg?raw';
import hemPositionAdjacent from './assets/icons/hem-position-adjacent.svg?raw';
import tabSlot from './assets/icons/tab-slot.svg?raw';
import crossSlot from './assets/icons/cross-slot.svg?raw';
import crossSlotAbove from './assets/icons/cross-slot-above.svg?raw';
import crossSlotBelow from './assets/icons/cross-slot-below.svg?raw';
import tabSlotLayoutTabs from './assets/icons/tab-slot-layout-tabs.svg?raw';
import tabSlotLayoutFingers from './assets/icons/tab-slot-layout-fingers.svg?raw';
import tabSlotEndsGaps from './assets/icons/tab-slot-ends-gaps.svg?raw';
import tabSlotEndsFingers from './assets/icons/tab-slot-ends-fingers.svg?raw';
import tabSlotBoth from './assets/icons/tab-slot-both.svg?raw';
import tabSlotTabs from './assets/icons/tab-slot-tabs.svg?raw';
import tabSlotSlots from './assets/icons/tab-slot-slots.svg?raw';
import tabSlotCornersNone from './assets/icons/tab-slot-corners-none.svg?raw';
import tabSlotCornersChamfer from './assets/icons/tab-slot-corners-chamfer.svg?raw';
import tabSlotCornersFillet from './assets/icons/tab-slot-corners-fillet.svg?raw';
import tabSlotReliefNone from './assets/icons/tab-slot-relief-none.svg?raw';
import tabSlotReliefDogbone from './assets/icons/tab-slot-relief-dogbone.svg?raw';
import tabSlotReliefRounded from './assets/icons/tab-slot-relief-rounded.svg?raw';
import bend from './assets/icons/bend.svg?raw';
import bendLineStart from './assets/icons/bend-line-start.svg?raw';
import bendLineCenter from './assets/icons/bend-line-center.svg?raw';
import bendLineEnd from './assets/icons/bend-line-end.svg?raw';
import bendFixedLarge from './assets/icons/bend-fixed-large.svg?raw';
import bendFixedSmall from './assets/icons/bend-fixed-small.svg?raw';
import bendDirectionDefault from './assets/icons/bend-direction-default.svg?raw';
import bendDirectionFlipped from './assets/icons/bend-direction-flipped.svg?raw';
import unfold from './assets/icons/unfold.svg?raw';
import unfoldAll from './assets/icons/unfold-all.svg?raw';
import unfoldSelected from './assets/icons/unfold-selected.svg?raw';
import refold from './assets/icons/refold.svg?raw';
import flatPattern from './assets/icons/flat-pattern.svg?raw';
import flatPatternDxf from './assets/icons/flat-pattern-dxf.svg?raw';
import flatPatternTable from './assets/icons/flat-pattern-table.svg?raw';
import nest from './assets/icons/nest.svg?raw';
import nestQuarter from './assets/icons/nest-quarter.svg?raw';
import nestHalf from './assets/icons/nest-half.svg?raw';
import nestNone from './assets/icons/nest-none.svg?raw';
import sheetRule from './assets/icons/sheet-rule.svg?raw';
import sheetBendReliefNone from './assets/icons/sheet-bend-relief-none.svg?raw';
import sheetBendReliefRound from './assets/icons/sheet-bend-relief-round.svg?raw';
import sheetBendReliefSquare from './assets/icons/sheet-bend-relief-square.svg?raw';
import sheetCornerMiter from './assets/icons/sheet-corner-miter.svg?raw';
import sheetCornerOverlap from './assets/icons/sheet-corner-overlap.svg?raw';
import sheetCornerOpen from './assets/icons/sheet-corner-open.svg?raw';
import sheetCornerReliefNone from './assets/icons/sheet-corner-relief-none.svg?raw';
import sheetCornerReliefRound from './assets/icons/sheet-corner-relief-round.svg?raw';
import sheetCornerReliefSquare from './assets/icons/sheet-corner-relief-square.svg?raw';
import surfaceExtrude from './assets/icons/surface-extrude.svg?raw';
import surfaceExtrudeOne from './assets/icons/surface-extrude-one.svg?raw';
import surfaceExtrudeTwo from './assets/icons/surface-extrude-two.svg?raw';
import surfaceExtrudeSymmetric from './assets/icons/surface-extrude-symmetric.svg?raw';
import surfaceRevolve from './assets/icons/surface-revolve.svg?raw';
import surfaceRevolvePartial from './assets/icons/surface-revolve-partial.svg?raw';
import surfaceRevolveFull from './assets/icons/surface-revolve-full.svg?raw';
import surfaceRevolveOne from './assets/icons/surface-revolve-one.svg?raw';
import surfaceRevolveTwo from './assets/icons/surface-revolve-two.svg?raw';
import surfaceRevolveSymmetric from './assets/icons/surface-revolve-symmetric.svg?raw';
import surfaceLoft from './assets/icons/surface-loft.svg?raw';
import surfaceSweep from './assets/icons/surface-sweep.svg?raw';
import surfaceSweepParallel from './assets/icons/surface-sweep-parallel.svg?raw';
import surfaceSweepPerpendicular from './assets/icons/surface-sweep-perpendicular.svg?raw';
import ruled from './assets/icons/ruled.svg?raw';
import ruledNormal from './assets/icons/ruled-normal.svg?raw';
import ruledTangent from './assets/icons/ruled-tangent.svg?raw';
import ruledDirection from './assets/icons/ruled-direction.svg?raw';
import patch from './assets/icons/patch.svg?raw';
import patchTouch from './assets/icons/patch-touch.svg?raw';
import patchTangent from './assets/icons/patch-tangent.svg?raw';
import patchCurvature from './assets/icons/patch-curvature.svg?raw';
import stitch from './assets/icons/stitch.svg?raw';
import unstitch from './assets/icons/unstitch.svg?raw';
import reverseNormal from './assets/icons/reverse-normal.svg?raw';
import thicken from './assets/icons/thicken.svg?raw';
import surfaceThickenOne from './assets/icons/surface-thicken-one.svg?raw';
import surfaceThickenSymmetric from './assets/icons/surface-thicken-symmetric.svg?raw';
import boundaryFill from './assets/icons/boundary-fill.svg?raw';
import referenceMesh from './assets/icons/reference-mesh.svg?raw';
import surfaceAnalysis from './assets/icons/surface-analysis.svg?raw';
import compareReference from './assets/icons/compare-reference.svg?raw';
import analysisZebra from './assets/icons/analysis-zebra.svg?raw';
import analysisCurvature from './assets/icons/analysis-curvature.svg?raw';
import analysisContinuity from './assets/icons/analysis-continuity.svg?raw';
import zebraVertical from './assets/icons/zebra-vertical.svg?raw';
import curvatureGaussian from './assets/icons/curvature-gaussian.svg?raw';
import curvatureMean from './assets/icons/curvature-mean.svg?raw';
import curvatureMaximum from './assets/icons/curvature-maximum.svg?raw';
import curvatureMinimum from './assets/icons/curvature-minimum.svg?raw';
import trim from './assets/icons/trim.svg?raw';
import extend from './assets/icons/extend.svg?raw';
import untrim from './assets/icons/untrim.svg?raw';
import offsetSurface from './assets/icons/offset-surface.svg?raw';
import extendNatural from './assets/icons/extend-natural.svg?raw';
import extendTangent from './assets/icons/extend-tangent.svg?raw';
import extendPerpendicular from './assets/icons/extend-perpendicular.svg?raw';
import untrimAll from './assets/icons/untrim-all.svg?raw';
import untrimInternal from './assets/icons/untrim-internal.svg?raw';
import untrimExternal from './assets/icons/untrim-external.svg?raw';
import untrimManual from './assets/icons/untrim-manual.svg?raw';
import sweep from './assets/icons/sweep.svg?raw';
import sweepParallel from './assets/icons/sweep-parallel.svg?raw';
import sweepPerpendicular from './assets/icons/sweep-perpendicular.svg?raw';
import timelineEnd from './assets/icons/timeline-end.svg?raw';
import timelineMarker from './assets/icons/timeline-marker.svg?raw';
import timelineNext from './assets/icons/timeline-next.svg?raw';
import timelinePrev from './assets/icons/timeline-prev.svg?raw';
import timelineStart from './assets/icons/timeline-start.svg?raw';

import exportStep from '../../vendor/svg-sketcher/src/assets/icons/export.svg?raw';
import home from './assets/icons/home.svg?raw';
import fit from '../../vendor/svg-sketcher/src/assets/icons/fit-view.svg?raw';
import github from '../../vendor/svg-sketcher/src/assets/icons/github.svg?raw';
import open from '../../vendor/svg-sketcher/src/assets/icons/open.svg?raw';
import redo from '../../vendor/svg-sketcher/src/assets/icons/redo.svg?raw';
import select from '../../vendor/svg-sketcher/src/assets/icons/select.svg?raw';
import themeDark from '../../vendor/svg-sketcher/src/assets/icons/theme-dark.svg?raw';
import themeLight from '../../vendor/svg-sketcher/src/assets/icons/theme-light.svg?raw';
import remove from '../../vendor/svg-sketcher/src/assets/icons/delete.svg?raw';
import undo from '../../vendor/svg-sketcher/src/assets/icons/undo.svg?raw';

export const constructionModeIcons: Record<ConstructionMode, string> = {
	offsetPlane,
	angledPlane,
	midplane,
	planeThroughEdges,
	planeThroughPoints,
	tangentPlane,
	perpendicularPlane,
	planeAlongPath,
	surfaceAxis,
	perpendicularFace,
	twoPlanes,
	twoPoints,
	edgeAxis,
	spacePoint,
	vertexPoint,
	fitSpline: splineFit,
};

export const axisPickSourceIcons: Record<AxisPickSource, string> = {
	auto: pickAny,
	line: pickSketchLine,
	edge: pickBodyEdge,
	face: moveFaces,
	origin: pickOriginAxis,
};

export const patternObjectIcons: Record<PatternObjectType, string> = {
	bodies: box,
	faces: moveFaces,
	features: patternFeatures,
	construction: patternConstruction,
};

export const coilSectionIcons: Record<CoilSection, string> = {
	circular: coilCircular,
	square: coilSquare,
	triangular_external: coilTriangularExternal,
	triangular_internal: coilTriangularInternal,
};

export const gearTypeIcons: Record<GearType, string> = {
	spur: gearSpur,
	helical: gearHelical,
	herringbone: gearHerringbone,
	internal: gearInternal,
	rack: gearRack,
	bevel: gearBevel,
	worm: gearWorm,
	worm_wheel: gearWormWheel,
	pulley: gearPulley,
	belt: gearBelt,
};

export const boreTypeIcons: Record<BoreType, string> = {
	round: boreRound,
	keyway: boreKeyway,
	d_flat: boreDFlat,
};

export const patchContinuityIcons: Record<PatchContinuity, string> = {
	g0: patchTouch,
	g1: patchTangent,
	g2: patchCurvature,
};

export const sheetCornerIcons: Record<SheetCorner, string> = {
	miter: sheetCornerMiter, overlap: sheetCornerOverlap, open: sheetCornerOpen,
};

export const cornerReliefIcons: Record<ReliefShape, string> = {
	none: sheetCornerReliefNone, round: sheetCornerReliefRound, square: sheetCornerReliefSquare,
};

export const tabCornerIcons: Record<TabCornerShape, string> = {
	none: tabSlotCornersNone, chamfer: tabSlotCornersChamfer, fillet: tabSlotCornersFillet,
};

export const slotReliefIcons: Record<SlotReliefShape, string> = {
	none: tabSlotReliefNone, dogbone: tabSlotReliefDogbone, rounded: tabSlotReliefRounded,
};

export const bendReliefIcons: Record<ReliefShape, string> = {
	none: sheetBendReliefNone, round: sheetBendReliefRound, square: sheetBendReliefSquare,
};

export const mircadIcons = {
	plane,
	axis,
	point,
	curve: splineFit,
	splineEdit, splineAdd,
	splineAuto, splineBound, splineFree,
	splineNormal, splineTangent,
	splineForward, splineReverse,
	splineOpen, splineClosed,
	new: newSketch,
	newDocument,
	newPart,
	body,
	surface,
	baseFlange,
	baseFlangeDefault,
	baseFlangeFlipped,
	contourFlange,
	contourFlangeOne,
	contourFlangeSymmetric,
	contourFlangeOuter,
	contourFlangeInner,
	flange,
	flangeMeasureOuter,
	flangeMeasureInner,
	flangeMeasureWall,
	flangePositionInside,
	flangePositionOutside,
	flangePositionAdjacent,
	hem,
	hemFlat,
	hemOpen,
	hemRolled,
	hemTeardrop,
	hemRope,
	hemPositionInside,
	hemPositionOutside,
	hemPositionAdjacent,
	tabSlot,
	tabSlotBoth,
	tabSlotTabs,
	tabSlotSlots,
	tabSlotLayoutTabs,
	tabSlotLayoutFingers,
	tabSlotEndsGaps,
	tabSlotEndsFingers,
	crossSlot,
	crossSlotAbove,
	crossSlotBelow,
	bend,
	bendLineStart,
	bendLineCenter,
	bendLineEnd,
	bendFixedLarge,
	bendFixedSmall,
	bendDirectionDefault,
	bendDirectionFlipped,
	unfold,
	unfoldAll,
	unfoldSelected,
	refold,
	flatPattern,
	flatPatternDxf,
	flatPatternTable,
	nest,
	nestQuarter,
	nestHalf,
	nestNone,
	sheetRule,
	surfaceExtrude,
	surfaceExtrudeOne,
	surfaceExtrudeTwo,
	surfaceExtrudeSymmetric,
	surfaceRevolve,
	surfaceRevolvePartial,
	surfaceRevolveFull,
	surfaceRevolveOne,
	surfaceRevolveTwo,
	surfaceRevolveSymmetric,
	surfaceLoft,
	surfaceSweep,
	surfaceSweepParallel,
	surfaceSweepPerpendicular,
	ruled,
	ruledNormal,
	ruledTangent,
	ruledDirection,
	patch,
	stitch,
	unstitch,
	reverseNormal,
	thicken,
	surfaceThickenOne,
	surfaceThickenSymmetric,
	boundaryFill,
	reference: referenceMesh,
	surfaceAnalysis,
	compareReference,
	analysisZebra,
	analysisCurvature,
	analysisContinuity,
	zebraVertical,
	zebraHorizontal: analysisZebra,
	curvatureGaussian,
	curvatureMean,
	curvatureMaximum,
	curvatureMinimum,
	trim,
	extend,
	untrim,
	offsetSurface,
	extendNatural,
	extendTangent,
	extendPerpendicular,
	untrimAll,
	untrimInternal,
	untrimExternal,
	untrimManual,
	assembly,
	check,
	chevronDown,
	duplicate,
	ground,
	insertFile,
	insertPart,
	joint,
	jointRigid,
	jointRevolute,
	jointSlider,
	jointCylindrical,
	jointPinSlot,
	jointPlanar,
	jointBall,
	asBuiltJoint,
	rigidGroup,
	folder,
	motionLink,
	interference,
	explode,
	autoExplode,
	bom,
	camAdaptive,
	camBore,
	camChamfer,
	camContour,
	camDrill,
	camFace,
	camMachine,
	camNextOperation,
	camParallel,
	camPocket,
	camPost,
	camPreviousOperation,
	camProgram,
	camRough,
	camSetup,
	camSimulate,
	camTool,
	camWaterline,
	camToolLibrary,
	box,
	cylinder,
	cone,
	sphere,
	torus,
	coil,
	gear,
	pipe,
	pipeSolid,
	pipeHollow,
	revolve,
	revolvePartial,
	revolveFull,
	revolveOne,
	revolveTwo,
	revolveSymmetric,
	extrude,
	extrudeOne,
	extrudeTwo,
	extrudeSymmetric,
	fillet,
	filletConstant,
	filletChord,
	filletVariable,
	filletAsymmetric,
	filletRollingBall,
	filletSetback,
	chamfer,
	chamferEqual,
	chamferTwoDistances,
	chamferAngle,
	chamferMiter,
	chamferFacet,
	chamferBlend,
	chamferSmoothBlend,
	pull,
	combine,
	splitBody,
	loft,
	sweep,
	sweepParallel,
	sweepPerpendicular,
	hole,
	holeSimple,
	holeCounterbore,
	holeCountersink,
	holeSingle,
	holeMultiple,
	holePlain,
	holeClearance,
	holeTapped,
	holeDistance,
	holeThrough,
	holeFlat,
	holeAngle,
	cellGrid,
	cellCut,
	cellRaised,
	cellReverse,
	cellWhole,
	cellFree,
	cellSnap,
	cellSameClip,
	cellHexagon,
	cellSquare,
	cellCircle,
	cellTriangle,
	cellPolygon,
	cellVoronoi,
	emboss,
	embossRaised,
	embossSunk,
	thread,
	threadRight,
	threadLeft,
	threadFull,
	threadLength,
	draft,
	mirror,
	rectangularPattern,
	patternOneDirection,
	patternSymmetric,
	circularPattern,
	circularPatternFull,
	circularPatternPartial,
	circularPatternSymmetric,
	pathPattern,
	pathPatternDistance,
	pathPatternFraction,
	pathPatternOneDirection,
	pathPatternSymmetric,
	pathPatternIdentical,
	pathPatternDirection,
	move,
	moveFaces,
	moveTranslate,
	moveRotate,
	movePointToPoint,
	movePointToPosition,
	align,
	scale,
	scaleUniform,
	scalePerAxis,
	section,
	measure,
	removeFeature,
	remove,
	shell,
	shellInside,
	shellOutside,
	shellBoth,
	save,
	saveAs,
	open,
	undo,
	redo,
	shuffle,
	pause,
	resume,
	edit,
	rename,
	timelineStart,
	timelinePrev,
	timelineNext,
	timelineEnd,
	timelineMarker,
	export: exportStep,
	home,
	fit,
	projectionOrtho,
	projectionPerspective,
	ambientOcclusion,
	github,
	sketch,
	select,
	eye,
	eyeOff,
	opNewBody,
	opJoin,
	opCut,
	opIntersect,
	themeDark,
	themeLight,
};
