export type NodeId = number;

export interface FormProps {
  value?: string;
  checked?: boolean;
  selectedIndex?: number;
}

export interface ElementNode {
  id: NodeId;
  t: "el";
  tag: string;
  ns?: string;
  attrs: Record<string, string>;
  children: SerializedNode[];
  props?: FormProps;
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
  viewport: { width: number; height: number };
}

export type Op =
  | { k: "add"; parent: NodeId; before: NodeId | null; node: SerializedNode }
  | { k: "remove"; id: NodeId }
  | { k: "attr"; id: NodeId; name: string; value: string | null }
  | { k: "text"; id: NodeId; text: string }
  | { k: "prop"; id: NodeId; props: FormProps };

export interface Batch {
  seq: number;
  ops: Op[];
}

export interface BatchStats {
  records: number;
  changes: number;
  ops: number;
}
