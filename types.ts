// Shared types between the server and the portami app (mirrored from
// src/api/types.ts in the app — keep them in sync).

export type LatLng = { lat: number; lng: number };

export type Stop = {
  id: string;
  name: string;
  lat: number;
  lng: number;
};

export type Schedule = {
  daysOfWeek: number[]; // [0..6]
  intervals: Array<{ start: string; end: string }>; // "HH:MM"
};

export type VehicleKind = 'bus' | 'train' | 'tram' | 'metro' | 'other';

export type StopRequestInfo = {
  type: 'button' | 'shout' | 'app' | 'other' | 'unknown';
  notes?: string;
  buttonPhotoUrl?: string;
  confirmations?: number;
  updatedAt?: number;
};

export type Route = {
  id: string;
  name: string;
  stops: Stop[];
  polyline: Array<[number, number]>; // [lat, lng]
  createdBy: string; // pubkey b64url
  version: number;
  active: boolean;
  createdAt?: number;
  vehicleKind?: VehicleKind;
  schedules?: Schedule[];
  operator?: string;
  direction?: string;
  stopRequest?: StopRequestInfo;
};

export type BusReport = {
  id: string;
  routeId: string;
  plate: string;
  observedAt: number;
  hasStopButton?: boolean;
  buttonPhotoUrl?: string;
  notes?: string;
  reportedBy: string;
};

export type IncidentKind = 'cancellation' | 'delay' | 'diversion' | 'other';
export type Incident = {
  id: string;
  routeId: string;
  kind: IncidentKind;
  reason: string;
  reportedBy: string;
  ts: number;
  endsAt?: number;
  resolved: boolean;
  resolvedBy?: string;
  resolvedAt?: number;
};

export type GPSSample = {
  ts: number;
  lat: number;
  lng: number;
  acc: number;
  speed?: number;
};

export type Trip = {
  id: string;
  routeId: string;
  routeVersionAtStart: number;
  startedAt: number;
  endedAt?: number;
  anonId: string;
  ownerPubKey: string; // pubkey that started and owns this trip
  lastSample?: GPSSample;
};

export type RouteEditProposal = {
  id: string;
  routeId: string;
  routeVersionAtProposal: number;
  author: string;
  authorAnonId: string;
  title: string;
  rationale?: string;
  diff: unknown[];
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  createdAt: number;
  appliedAt?: number;
  expiresAt: number;
  approvals: number;
  rejections: number;
};

export type ProposalVote = {
  proposalId: string;
  voter: string;
  kind: 'approve' | 'reject';
  ts: number;
  sig: string;
};

export type Detour = {
  id: string;
  routeId: string;
  ts: number;
  reason: string;
  altPolyline: Array<[number, number]>;
  reporter: string;
};

// ============================================================
// Journey planning (A → B)
// ============================================================

export type JourneyStep =
  | {
    kind: 'walk';
    from: LatLng;
    to: LatLng;
    distanceM: number;
    durationS: number;
  }
  | {
    kind: 'ride';
    routeId: string;
    routeName: string;
    vehicleKind?: 'bus' | 'train' | 'tram' | 'metro' | 'other';
    fromStopId: string;
    fromStopName: string;
    toStopId: string;
    toStopName: string;
    rideDistanceM: number;
    nextDepartureUtc?: number;
  };

export type Journey = {
  id: string;
  from: LatLng;
  to: LatLng;
  steps: JourneyStep[];
  totalDurationS: number;
  totalWalkM: number;
  totalRideM: number;
  boardings: number;
  departAfterUtc: number;
  arriveByUtc: number;
  maxRequiredWalkSpeedMs: number;
};

export type JourneyPlanRequest = {
  from: LatLng;
  to: LatLng;
  departAfterUtc?: number;
  maxWalkSpeedMs?: number;
  maxBoardings?: number;
  walkRadiusM?: number;
  excludeRouteIds?: string[];
  vehicleKinds?: Array<'bus' | 'train' | 'tram' | 'metro' | 'other'>;
};

export type JourneyPlanResponse = {
  journeys: Journey[];
  considered: Array<{ routeId: string; reason: string }>;
};

// Health / status
export type ServerStatus = 'normal' | 'saturated' | 'stopped';

export type HealthResponse = {
  status: ServerStatus;
  uptimeSec: number;
  tripsActive: number;
  routes: number;
  pendingProposals: number;
  /** ISO timestamp */
  ts: string;
};
