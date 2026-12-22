import { Matrix4, Vector3 } from 'three';

const AXES = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
const USUAL_FRONT = { x: '+z', y: '+z', z: '-y' };

// The rotation that stands a model up and turns its front to the camera. A model that declares nothing
// already follows glTF: up is +Y and the front is +Z.
export function standUp(upAxis, frontAxis) {
  if (!AXES[upAxis]) return new Matrix4();
  const front = /^[+-][xyz]$/.test(frontAxis ?? '') && frontAxis[1] !== upAxis ? frontAxis : USUAL_FRONT[upAxis];
  const up = new Vector3(...AXES[upAxis]);
  const forward = new Vector3(...AXES[front[1]]).multiplyScalar(front[0] === '-' ? -1 : 1);
  return new Matrix4().makeBasis(new Vector3().crossVectors(up, forward), up, forward).transpose();
}
