export type NodeId = number;

export interface FormProps {
  value?: string;
  checked?: boolean;
  selectedIndex?: number;
  currentTime?: number;
  paused?: boolean;
}

export interface ShadowNode {
  id: NodeId;
  children: SerializedNode[];
  adopted?: number[];
}

export interface SheetDef {
  id: number;
  css: string;
}

export interface ElementNode {
  id: NodeId;
  t: "el";
  tag: string;
  ns?: string;
  attrs: Record<string, string>;
  children: SerializedNode[];
  props?: FormProps;
  css?: string;
  shadow?: ShadowNode;
}

export interface TextNode {
  id: NodeId;
  t: "text";
  text: string;
}

export interface CommentNode {
  id: NodeId;
  t: "comment";
  text: string;
}

export type SerializedNode = ElementNode | TextNode | CommentNode;

export interface Snapshot {
  url: string;
  root: ElementNode;
  sheets?: SheetDef[];
  adopted?: number[];
  viewport: { width: number; height: number };
}

export type Op =
  | { k: "add"; parent: NodeId; before: NodeId | null; node: SerializedNode }
  | { k: "remove"; id: NodeId }
  | { k: "attr"; id: NodeId; name: string; value: string | null }
  | { k: "text"; id: NodeId; text: string }
  | { k: "prop"; id: NodeId; props: FormProps }
  | { k: "cssInsert"; id: NodeId; index: number; rule: string }
  | { k: "cssDelete"; id: NodeId; index: number }
  | { k: "sheets"; sheets: SheetDef[] }
  | { k: "shadow"; host: NodeId; node: ShadowNode }
  | { k: "adopted"; id: NodeId | null; sheets: number[] };

export interface Batch {
  seq: number;
  ops: Op[];
}

export interface BatchStats {
  records: number;
  changes: number;
  ops: number;
  since: number;
}
